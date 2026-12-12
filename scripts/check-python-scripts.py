#!/usr/bin/env python3
"""Zero-dependency static syntax and undefined-name (F821) checker for `scripts/**/*.py`.

Runs during `npm run check` (pre-build in CI and Pages) so undefined symbols like a stale
regex reference in live-VM smoke scripts fail immediately instead of 10 minutes into CI.
Compatible with Python 3.10 through 3.15+ (including PEP 649 deferred annotations and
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


def _extract_target_names(target: ast.AST, out: set[str]) -> None:
    if isinstance(target, ast.Name):
        out.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            _extract_target_names(elt, out)
    elif isinstance(target, ast.Starred):
        _extract_target_names(target.value, out)


def _collect_pattern_names(pattern: ast.AST, out: set[str]) -> None:
    match_as = getattr(ast, "MatchAs", None)
    match_star = getattr(ast, "MatchStar", None)
    match_mapping = getattr(ast, "MatchMapping", None)
    if match_as and isinstance(pattern, match_as):
        if pattern.name:
            out.add(pattern.name)
    elif match_star and isinstance(pattern, match_star):
        if pattern.name:
            out.add(pattern.name)
    elif match_mapping and isinstance(pattern, match_mapping):
        if pattern.rest:
            out.add(pattern.rest)
    for child in ast.iter_child_nodes(pattern):
        _collect_pattern_names(child, out)


def _collect_scope_bindings(
    stmts: list[ast.stmt],
    param_names: set[str] | None = None,
) -> tuple[set[str], set[str], set[str], set[str]]:
    """Return `(runtime_bound, annotation_only, aug_del_only, explicit_global_bound)` within a single lexical scope."""
    runtime_bound: set[str] = set(param_names or ())
    ann_declared: set[str] = set()
    aug_del_names: set[str] = set()
    global_decls: set[str] = set()

    def visit_expr(node: ast.AST) -> None:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if isinstance(node, ast.Lambda):
            # Lambda default expressions evaluate in the enclosing scope; only the body is inner.
            for d in node.args.defaults:
                visit_expr(d)
            for d in node.args.kw_defaults:
                if d is not None:
                    visit_expr(d)
            return
        if isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
            runtime_bound.add(node.target.id)
        for child in ast.iter_child_nodes(node):
            visit_expr(child)

    def visit_stmt(stmt: ast.AST) -> None:
        if isinstance(stmt, ast.Global):
            global_decls.update(stmt.names)
            return
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            runtime_bound.add(stmt.name)
            for dec in stmt.decorator_list:
                visit_expr(dec)
            for d in stmt.args.defaults:
                visit_expr(d)
            for d in stmt.args.kw_defaults:
                if d is not None:
                    visit_expr(d)
            return
        if isinstance(stmt, ast.ClassDef):
            runtime_bound.add(stmt.name)
            for dec in stmt.decorator_list:
                visit_expr(dec)
            for base in stmt.bases:
                visit_expr(base)
            for kw in stmt.keywords:
                visit_expr(kw.value)
            return
        if isinstance(stmt, (ast.Import, ast.ImportFrom)):
            for alias in stmt.names:
                bound_name = alias.asname or alias.name.split(".", 1)[0]
                if bound_name != "*":
                    runtime_bound.add(bound_name)
            return
        if isinstance(stmt, ast.Assign):
            for t in stmt.targets:
                _extract_target_names(t, runtime_bound)
                visit_expr(t)
            visit_expr(stmt.value)
            return
        if isinstance(stmt, ast.AugAssign):
            if isinstance(stmt.target, ast.Name):
                aug_del_names.add(stmt.target.id)
            visit_expr(stmt.target)
            visit_expr(stmt.value)
            return
        if isinstance(stmt, ast.AnnAssign):
            visit_expr(stmt.target)
            if stmt.value is not None:
                _extract_target_names(stmt.target, runtime_bound)
                visit_expr(stmt.value)
            elif isinstance(stmt.target, ast.Name):
                ann_declared.add(stmt.target.id)
            visit_expr(stmt.annotation)
            return
        if isinstance(stmt, (ast.For, ast.AsyncFor)):
            _extract_target_names(stmt.target, runtime_bound)
            visit_expr(stmt.target)
            visit_expr(stmt.iter)
            for s in stmt.body:
                visit_stmt(s)
            for s in stmt.orelse:
                visit_stmt(s)
            return
        if isinstance(stmt, (ast.With, ast.AsyncWith)):
            for item in stmt.items:
                visit_expr(item.context_expr)
                if item.optional_vars is not None:
                    _extract_target_names(item.optional_vars, runtime_bound)
                    visit_expr(item.optional_vars)
            for s in stmt.body:
                visit_stmt(s)
            return
        if isinstance(stmt, ast.Try) or (hasattr(ast, "TryStar") and isinstance(stmt, ast.TryStar)):
            for s in stmt.body:
                visit_stmt(s)
            for handler in stmt.handlers:
                if handler.name:
                    runtime_bound.add(handler.name)
                if handler.type is not None:
                    visit_expr(handler.type)
                for s in handler.body:
                    visit_stmt(s)
            for s in stmt.orelse:
                visit_stmt(s)
            for s in stmt.finalbody:
                visit_stmt(s)
            return
        if hasattr(ast, "Match") and isinstance(stmt, ast.Match):
            visit_expr(stmt.subject)
            for case in stmt.cases:
                _collect_pattern_names(case.pattern, runtime_bound)
                if case.guard is not None:
                    visit_expr(case.guard)
                for s in case.body:
                    visit_stmt(s)
            return
        if hasattr(ast, "TypeAlias") and isinstance(stmt, ast.TypeAlias):
            if isinstance(stmt.name, ast.Name):
                runtime_bound.add(stmt.name.id)
            return
        if isinstance(stmt, (ast.If, ast.While)):
            visit_expr(stmt.test)
            for s in stmt.body:
                visit_stmt(s)
            for s in stmt.orelse:
                visit_stmt(s)
            return
        if isinstance(stmt, ast.Delete):
            def visit_del_target(target: ast.AST) -> None:
                if isinstance(target, ast.Name):
                    aug_del_names.add(target.id)
                elif isinstance(target, (ast.Tuple, ast.List)):
                    for elt in target.elts:
                        visit_del_target(elt)
                else:
                    visit_expr(target)

            for t in stmt.targets:
                visit_del_target(t)
            return
        visit_expr(stmt)

    for s in stmts:
        visit_stmt(s)

    return (
        runtime_bound,
        ann_declared - runtime_bound,
        aug_del_names - runtime_bound,
        global_decls & runtime_bound,
    )


def _collect_scoped_metadata(
    tree: ast.Module,
) -> tuple[
    dict[tuple[str, str, int], dict[str, list[int]]],
    dict[int, dict[str, list[int]]],
    dict[tuple[str, str, int], set[str]],
    dict[tuple[str, str, int], set[str]],
    dict[tuple[str, str, int], set[str]],
    set[str],
]:
    """Collect per-scope load lines, PEP 649 annotation load lines, annotation-only names, aug/del-only names, comprehension-only targets, and module runtime bindings."""
    scoped_loads: dict[tuple[str, str, int], dict[str, list[int]]] = {}
    ann_scope_loads: dict[int, dict[str, list[int]]] = {}
    scope_ann_only: dict[tuple[str, str, int], set[str]] = {}
    scope_aug_del_only: dict[tuple[str, str, int], set[str]] = {}
    scope_runtime: dict[tuple[str, str, int], set[str]] = {}
    scope_comp_targets: dict[tuple[str, str, int], set[str]] = {}
    explicit_global_bindings: set[str] = set()
    inlined_comps = sys.version_info >= (3, 12)

    def record(key: tuple[str, str, int], name: str, lineno: int) -> None:
        scoped_loads.setdefault(key, {}).setdefault(name, []).append(lineno)

    def record_ann(owner_lineno: int, name: str, lineno: int) -> None:
        ann_scope_loads.setdefault(owner_lineno, {}).setdefault(name, []).append(lineno)

    def walk_ann(node: ast.AST, owner_lineno: int, enclosing_key: tuple[str, str, int]) -> None:
        for child in ast.walk(node):
            if isinstance(child, ast.Name) and isinstance(child.ctx, ast.Load):
                record_ann(owner_lineno, child.id, child.lineno)
                if sys.version_info < (3, 14):
                    record(enclosing_key, child.id, child.lineno)

    def walk_node(
        node: ast.AST,
        key: tuple[str, str, int],
        shadowed: frozenset[str] = frozenset(),
    ) -> None:
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            if node.id not in shadowed:
                record(key, node.id, node.lineno)
            return
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for dec in node.decorator_list:
                walk_node(dec, key, shadowed)
            for d in node.args.defaults:
                walk_node(d, key, shadowed)
            for d in node.args.kw_defaults:
                if d is not None:
                    walk_node(d, key, shadowed)
            param_names: set[str] = set()
            for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
                param_names.add(arg.arg)
                if arg.annotation is not None:
                    walk_ann(arg.annotation, node.lineno, key)
            if node.args.vararg:
                param_names.add(node.args.vararg.arg)
                if node.args.vararg.annotation is not None:
                    walk_ann(node.args.vararg.annotation, node.lineno, key)
            if node.args.kwarg:
                param_names.add(node.args.kwarg.arg)
                if node.args.kwarg.annotation is not None:
                    walk_ann(node.args.kwarg.annotation, node.lineno, key)
            if node.returns is not None:
                walk_ann(node.returns, node.lineno, key)
            fn_key = ("function", node.name, node.lineno)
            fn_runtime, fn_ann_only, fn_aug_del_only, fn_globals = _collect_scope_bindings(node.body, param_names)
            scope_runtime[fn_key] = fn_runtime
            if fn_ann_only:
                scope_ann_only[fn_key] = fn_ann_only
            if fn_aug_del_only:
                scope_aug_del_only[fn_key] = fn_aug_del_only
            explicit_global_bindings.update(fn_globals)
            for stmt in node.body:
                walk_node(stmt, fn_key)
            return
        if isinstance(node, ast.ClassDef):
            for dec in node.decorator_list:
                walk_node(dec, key, shadowed)
            for base in node.bases:
                walk_node(base, key, shadowed)
            for kw in node.keywords:
                walk_node(kw.value, key, shadowed)
            cls_key = ("class", node.name, node.lineno)
            cls_runtime, cls_ann_only, cls_aug_del_only, cls_globals = _collect_scope_bindings(node.body)
            scope_runtime[cls_key] = cls_runtime
            if cls_ann_only:
                scope_ann_only[cls_key] = cls_ann_only
            if cls_aug_del_only:
                scope_aug_del_only[cls_key] = cls_aug_del_only
            explicit_global_bindings.update(cls_globals)
            for stmt in node.body:
                walk_node(stmt, cls_key)
            return
        if isinstance(node, ast.Lambda):
            for d in node.args.defaults:
                walk_node(d, key, shadowed)
            for d in node.args.kw_defaults:
                if d is not None:
                    walk_node(d, key, shadowed)
            lam_key = ("function", "lambda", node.lineno)
            lam_params: set[str] = {
                arg.arg for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs)
            }
            if node.args.vararg:
                lam_params.add(node.args.vararg.arg)
            if node.args.kwarg:
                lam_params.add(node.args.kwarg.arg)
            lam_runtime, _, _, _ = _collect_scope_bindings([ast.Expr(value=node.body)], lam_params)
            scope_runtime.setdefault(lam_key, set()).update(lam_runtime)
            walk_node(node.body, lam_key)
            return
        if isinstance(node, ast.AugAssign):
            if isinstance(node.target, ast.Name) and node.target.id not in shadowed:
                record(key, node.target.id, node.target.lineno)
            walk_node(node.target, key, shadowed)
            walk_node(node.value, key, shadowed)
            return
        if isinstance(node, ast.Delete):
            def walk_del_target(target: ast.AST) -> None:
                if isinstance(target, ast.Name):
                    if target.id not in shadowed:
                        record(key, target.id, target.lineno)
                elif isinstance(target, (ast.Tuple, ast.List)):
                    for elt in target.elts:
                        walk_del_target(elt)
                else:
                    walk_node(target, key, shadowed)

            for t in node.targets:
                walk_del_target(t)
            return
        if isinstance(node, ast.AnnAssign):
            owner_line = 0 if key[0] == "module" else key[2]
            walk_node(node.target, key, shadowed)
            walk_ann(node.annotation, owner_line, key)
            if node.value is not None:
                walk_node(node.value, key, shadowed)
            return
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            is_gen = isinstance(node, ast.GeneratorExp)
            comp_name = (
                "genexpr"
                if is_gen
                else "listcomp"
                if isinstance(node, ast.ListComp)
                else "setcomp"
                if isinstance(node, ast.SetComp)
                else "dictcomp"
            )
            if node.generators:
                walk_node(node.generators[0].iter, key, shadowed)
            if is_gen or not inlined_comps:
                comp_key = ("function", comp_name, node.lineno)
                comp_runtime = scope_runtime.setdefault(comp_key, set())
                for idx, gen in enumerate(node.generators):
                    if idx > 0:
                        walk_node(gen.iter, comp_key)
                    walk_node(gen.target, comp_key)
                    _extract_target_names(gen.target, comp_runtime)
                    for cond in gen.ifs:
                        walk_node(cond, comp_key)
                if isinstance(node, ast.DictComp):
                    walk_node(node.key, comp_key)
                    walk_node(node.value, comp_key)
                else:
                    walk_node(node.elt, comp_key)
            else:
                # PEP 709: comprehension runs inside enclosing scope, but loop targets are local to the comprehension.
                comp_shadow = set(shadowed)
                for idx, gen in enumerate(node.generators):
                    if idx > 0:
                        walk_node(gen.iter, key, frozenset(comp_shadow))
                    walk_node(gen.target, key, frozenset(comp_shadow))
                    gen_targets: set[str] = set()
                    _extract_target_names(gen.target, gen_targets)
                    scope_comp_targets.setdefault(key, set()).update(gen_targets)
                    comp_shadow.update(gen_targets)
                    for cond in gen.ifs:
                        walk_node(cond, key, frozenset(comp_shadow))
                frozen = frozenset(comp_shadow)
                if isinstance(node, ast.DictComp):
                    walk_node(node.key, key, frozen)
                    walk_node(node.value, key, frozen)
                else:
                    walk_node(node.elt, key, frozen)
            return
        for child in ast.iter_child_nodes(node):
            walk_node(child, key, shadowed)

    mod_key = ("module", "top", 0)
    mod_runtime, mod_ann_only, mod_aug_del_only, _ = _collect_scope_bindings(tree.body)
    scope_runtime[mod_key] = mod_runtime
    if mod_ann_only:
        scope_ann_only[mod_key] = mod_ann_only
    if mod_aug_del_only:
        scope_aug_del_only[mod_key] = mod_aug_del_only
    for stmt in tree.body:
        walk_node(stmt, mod_key)
    scope_comp_only: dict[tuple[str, str, int], set[str]] = {
        k: targets - scope_runtime.get(k, set())
        for k, targets in scope_comp_targets.items()
    }
    return (
        scoped_loads,
        ann_scope_loads,
        scope_ann_only,
        scope_aug_del_only,
        scope_comp_only,
        mod_runtime | explicit_global_bindings,
    )


def _collect_nonlocal_bindings(scope: symtable.SymbolTable) -> set[str]:
    """Collect names assigned via `nonlocal` in nested scopes that resolve to `scope`."""
    bound: set[str] = set()

    def visit(child: symtable.SymbolTable, shadowed: frozenset[str]) -> None:
        next_shadowed = set(shadowed)
        for sym in child.get_symbols():
            name = sym.get_name()
            if name in shadowed:
                continue
            if sym.is_free() and (sym.is_assigned() or sym.is_imported()):
                bound.add(name)
            elif child.get_type() != "class" and (sym.is_local() or sym.is_parameter()):
                next_shadowed.add(name)
        frozen = frozenset(next_shadowed)
        for grandchild in child.get_children():
            visit(grandchild, frozen)

    for child in scope.get_children():
        visit(child, frozenset())
    return bound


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
    (
        scoped_loads,
        ann_scope_loads,
        scope_ann_only,
        scope_aug_del_only,
        scope_comp_only,
        module_defined,
    ) = _collect_scoped_metadata(tree)
    reported: set[tuple[str, int]] = set()

    def walk_scope(scope: symtable.SymbolTable, parent_lineno: int = 0) -> None:
        scope_type = scope.get_type()
        is_top = scope_type == "module"
        is_class = scope_type == "class"
        is_annotation = scope_type == "annotation"
        scope_line = 0 if is_top else (scope.get_lineno() or parent_lineno or 1)
        scope_key = (scope_type, scope.get_name(), scope_line)
        scope_load_map = (
            ann_scope_loads.get(scope_line) or ann_scope_loads.get(parent_lineno) or {}
            if is_annotation
            else scoped_loads.get(scope_key, {})
        )
        ann_only_here = scope_ann_only.get(scope_key, set())
        aug_del_only_here = scope_aug_del_only.get(scope_key, set())
        comp_only_here = scope_comp_only.get(scope_key, set())
        nonlocal_bound = _collect_nonlocal_bindings(scope) if scope_type == "function" else set()

        for sym in scope.get_symbols():
            name = sym.get_name()
            if not sym.is_referenced() and name not in aug_del_only_here:
                continue
            if name in _BUILTINS_AND_DUNDERS:
                continue
            if name in aug_del_only_here:
                if is_top or is_class:
                    if name in module_defined:
                        continue
                    is_unbound = True
                else:
                    if (
                        sym.is_free()
                        or name in nonlocal_bound
                        or (sym.is_declared_global() and name in module_defined)
                    ):
                        continue
                    is_unbound = True
            elif name in module_defined and (is_top or is_class or name not in ann_only_here):
                continue
            elif name in ann_only_here:
                if name in nonlocal_bound:
                    continue
                if name not in scope_load_map:
                    continue
                is_unbound = True
            elif is_top:
                # Under Python 3.12+ (PEP 709), inlined module-level comprehensions introduce
                # their loop target into the module symtable even though it is scoped to the
                # comprehension. Only flag module-level loads outside shadowed comprehensions.
                if name not in scope_load_map:
                    continue
                is_unbound = name not in module_defined
            elif name in comp_only_here and name in scope_load_map:
                # Under Python 3.12+ (PEP 709), a comprehension loop target reused outside its
                # comprehension (including in a separate comprehension) is not bound in the
                # enclosing function/class scope.
                is_unbound = (
                    name not in module_defined
                    and not sym.is_free()
                    and name not in nonlocal_bound
                )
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
                lines = scope_load_map.get(name) or [scope_line or 1]
                for line in lines:
                    key = (name, line)
                    if key not in reported:
                        reported.add(key)
                        errors.append(f"{filename}:{line}: undefined name '{name}' (F821)")
        for child in scope.get_children():
            walk_scope(child, scope_line)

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
