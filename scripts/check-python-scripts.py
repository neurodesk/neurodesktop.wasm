#!/usr/bin/env python3
"""Zero-dependency static syntax and undefined-name (F821) checker for `scripts/**/*.py`.

Runs during `npm run check` (pre-build in CI and Pages) so undefined symbols like a stale
regex reference in live-VM smoke scripts fail immediately instead of 10 minutes into CI.
Compatible with Python 3.10 through 3.15+ (including PEP 649 conditional annotations and
PEP 709 inlined comprehensions).
"""

from __future__ import annotations

import ast
import builtins
import symtable
import sys
from pathlib import Path

_BUILTINS_AND_DUNDERS: frozenset[str] = frozenset(dir(builtins)) | frozenset(
    {
        "__annotations__",
        "__annotate__",
        "__annotate_func__",
        "__builtins__",
        "__cached__",
        "__class__",
        "__classcell__",
        "__classdict__",
        "__classdictcell__",
        "__conditional_annotations__",
        "__doc__",
        "__file__",
        "__firstlineno__",
        "__loader__",
        "__name__",
        "__orig_bases__",
        "__package__",
        "__path__",
        "__spec__",
        "__static_attributes__",
        "__type_params__",
    }
)


def _has_star_import(tree: ast.AST) -> bool:
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            if any(alias.name == "*" for alias in node.names):
                return True
    return False


def _collect_module_walrus_bindings(tree: ast.Module) -> set[str]:
    """Collect module-level walrus (`:=`) targets, including inside PEP 709 comprehensions."""
    bound: set[str] = set()

    def visit(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            # Only expressions evaluated in the enclosing module scope can bind module walrus targets.
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in node.decorator_list:
                    visit(dec)
                for d in node.args.defaults:
                    visit(d)
                for d in node.args.kw_defaults:
                    if d is not None:
                        visit(d)
            elif isinstance(node, ast.ClassDef):
                for dec in node.decorator_list:
                    visit(dec)
                for base in node.bases:
                    visit(base)
                for kw in node.keywords:
                    visit(kw.value)
            elif isinstance(node, ast.Lambda):
                for d in node.args.defaults:
                    visit(d)
                for d in node.args.kw_defaults:
                    if d is not None:
                        visit(d)
            return
        if isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
            bound.add(node.target.id)
        for child in ast.iter_child_nodes(node):
            visit(child)

    for stmt in tree.body:
        visit(stmt)
    return bound


def _collect_scoped_load_lines(tree: ast.Module) -> dict[tuple[str, str, int], dict[str, list[int]]]:
    """Collect `ast.Name(Load)` line numbers grouped by `(scope_type, scope_name, scope_lineno)`."""
    scoped: dict[tuple[str, str, int], dict[str, list[int]]] = {}

    def record(key: tuple[str, str, int], name: str, lineno: int) -> None:
        scoped.setdefault(key, {}).setdefault(name, []).append(lineno)

    def walk_expr_or_stmt(node: ast.AST, key: tuple[str, str, int]) -> None:
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            record(key, node.id, node.lineno)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                walk_expr_or_stmt(dec, key)
            for d in node.args.defaults:
                walk_expr_or_stmt(d, key)
            for d in node.args.kw_defaults:
                if d is not None:
                    walk_expr_or_stmt(d, key)
            for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
                if arg.annotation is not None:
                    walk_expr_or_stmt(arg.annotation, key)
            if node.args.vararg and node.args.vararg.annotation is not None:
                walk_expr_or_stmt(node.args.vararg.annotation, key)
            if node.args.kwarg and node.args.kwarg.annotation is not None:
                walk_expr_or_stmt(node.args.kwarg.annotation, key)
            if node.returns is not None:
                walk_expr_or_stmt(node.returns, key)
            fn_key = ("function", node.name, node.lineno)
            for stmt in node.body:
                walk_expr_or_stmt(stmt, fn_key)
            return
        if isinstance(node, ast.ClassDef):
            for dec in node.decorator_list:
                walk_expr_or_stmt(dec, key)
            for base in node.bases:
                walk_expr_or_stmt(base, key)
            for kw in node.keywords:
                walk_expr_or_stmt(kw.value, key)
            cls_key = ("class", node.name, node.lineno)
            for stmt in node.body:
                walk_expr_or_stmt(stmt, cls_key)
            return
        if isinstance(node, ast.Lambda):
            for d in node.args.defaults:
                walk_expr_or_stmt(d, key)
            for d in node.args.kw_defaults:
                if d is not None:
                    walk_expr_or_stmt(d, key)
            lam_key = ("function", "lambda", node.lineno)
            walk_expr_or_stmt(node.body, lam_key)
            return
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            # First generator's iter is evaluated in enclosing scope; inner expressions may live in
            # a child comprehension scope (Python <3.12 or GeneratorExp) or enclosing scope (PEP 709).
            comp_name = (
                "genexpr"
                if isinstance(node, ast.GeneratorExp)
                else "listcomp"
                if isinstance(node, ast.ListComp)
                else "setcomp"
                if isinstance(node, ast.SetComp)
                else "dictcomp"
            )
            comp_key = ("function", comp_name, node.lineno)
            if node.generators:
                walk_expr_or_stmt(node.generators[0].iter, key)
            for idx, gen in enumerate(node.generators):
                if idx > 0:
                    walk_expr_or_stmt(gen.iter, comp_key)
                    walk_expr_or_stmt(gen.iter, key)
                for cond in gen.ifs:
                    walk_expr_or_stmt(cond, comp_key)
                    walk_expr_or_stmt(cond, key)
            if isinstance(node, ast.DictComp):
                walk_expr_or_stmt(node.key, comp_key)
                walk_expr_or_stmt(node.value, comp_key)
                walk_expr_or_stmt(node.key, key)
                walk_expr_or_stmt(node.value, key)
            else:
                walk_expr_or_stmt(node.elt, comp_key)
                walk_expr_or_stmt(node.elt, key)
            return
        for child in ast.iter_child_nodes(node):
            walk_expr_or_stmt(child, key)

    mod_key = ("module", "top", 0)
    for stmt in tree.body:
        walk_expr_or_stmt(stmt, mod_key)
    return scoped


def _collect_all_global_bindings(table: symtable.SymbolTable, out: set[str]) -> None:
    """Collect module-level bindings plus any name explicitly declared `global` and assigned."""
    is_top = table.get_type() == "module"
    for sym in table.get_symbols():
        if is_top and (sym.is_assigned() or sym.is_imported() or sym.is_namespace()):
            out.add(sym.get_name())
        elif not is_top and sym.is_declared_global() and (sym.is_assigned() or sym.is_imported()):
            out.add(sym.get_name())
    for child in table.get_children():
        _collect_all_global_bindings(child, out)


def check_source(src: str, filename: str) -> list[str]:
    """Return a list of syntax or undefined-name (F821) error strings for Python source `src`."""
    errors: list[str] = []
    try:
        compile(src, filename, "exec")
        tree = ast.parse(src, filename=filename)
    except SyntaxError as exc:
        errors.append(f"{filename}:{exc.lineno or 1}: SyntaxError: {exc.msg}")
        return errors

    if _has_star_import(tree):
        return errors

    table = symtable.symtable(src, filename, "exec")
    module_defined: set[str] = set()
    _collect_all_global_bindings(table, module_defined)
    module_defined.update(_collect_module_walrus_bindings(tree))
    scoped_loads = _collect_scoped_load_lines(tree)
    reported: set[tuple[str, int]] = set()

    def walk_scope(scope: symtable.SymbolTable) -> None:
        scope_type = scope.get_type()
        is_top = scope_type == "module"
        scope_key = (scope_type, scope.get_name(), 0 if is_top else (scope.get_lineno() or 1))
        scope_load_map = scoped_loads.get(scope_key, {})
        for sym in scope.get_symbols():
            name = sym.get_name()
            if not sym.is_referenced():
                continue
            if name in _BUILTINS_AND_DUNDERS or name in module_defined:
                continue
            # Module-level unbound reference, or inner-scope global reference missing from module
            if is_top:
                is_unbound = not (sym.is_assigned() or sym.is_imported() or sym.is_namespace())
            else:
                is_unbound = (
                    sym.is_global()
                    and not sym.is_local()
                    and not sym.is_parameter()
                    and not sym.is_assigned()
                    and not sym.is_imported()
                    and not sym.is_free()
                )
            if is_unbound:
                lines = scope_load_map.get(name) or [scope.get_lineno() or 1]
                for line in lines:
                    key = (name, line)
                    if key not in reported:
                        reported.add(key)
                        errors.append(f"{filename}:{line}: undefined name '{name}' (F821)")
        for child in scope.get_children():
            walk_scope(child)

    walk_scope(table)
    return errors


def check_targets(targets: list[Path]) -> tuple[int, list[str]]:
    py_files: list[Path] = []
    all_errors: list[str] = []
    for target in targets:
        if not target.exists():
            all_errors.append(f"{target}: path does not exist")
            continue
        if target.is_file():
            py_files.append(target)
        else:
            py_files.extend(
                sorted(p for p in target.rglob("*.py") if "__pycache__" not in p.parts)
            )
    for path in py_files:
        src = path.read_text(encoding="utf-8")
        all_errors.extend(check_source(src, str(path)))
    return len(py_files), all_errors


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    targets = (
        [Path(arg).resolve() for arg in sys.argv[1:]]
        if len(sys.argv) > 1
        else [repo_root / "scripts"]
    )
    count, errors = check_targets(targets)
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        print(f"Python script check FAILED ({len(errors)} error(s) across {count} file(s)).", file=sys.stderr)
        return 1
    if count == 0:
        print("Python script check FAILED (no .py files found).", file=sys.stderr)
        return 1
    print(f"Python script check: {count} files, 0 syntax errors, 0 undefined names (F821) [OK]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
