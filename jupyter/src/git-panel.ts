import type { JupyterFrontEnd, JupyterFrontEndPlugin } from "@jupyterlab/application";
import { Dialog, InputDialog, showDialog, showErrorMessage } from "@jupyterlab/apputils";
import { LabIcon } from "@jupyterlab/ui-components";
import { Widget } from "@lumino/widgets";
import { errorMessage, getBridge } from "./bridge";

const GIT_ICON = new LabIcon({
  name: "neurodesk:git-icon",
  svgstr: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M6 8.5v7M18 8.5c0 4.5-6 3.5-12 6"/></svg>`,
});

interface StatusItem {
  path: string;
  code: string;
}

const BTN_CSS =
  "padding:3px 7px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color2);color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;";
const PRIMARY_BTN_CSS =
  "padding:3px 8px;border:1px solid var(--jp-brand-color1);border-radius:4px;background:var(--jp-brand-color1);color:#fff;cursor:pointer;font-size:11px;";
const INPUT_CSS =
  "width:100%;box-sizing:border-box;padding:4px 6px;border:1px solid var(--jp-border-color1);border-radius:4px;background:var(--jp-layout-color0);color:var(--jp-ui-font-color1);font-size:12px;";

function smallBtn(label: string, title: string, onClick: () => void, primary = false): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.title = title;
  b.style.cssText = primary ? PRIMARY_BTN_CSS : BTN_CSS;
  b.addEventListener("click", onClick);
  return b;
}

class NeurodeskGitPanel extends Widget {
  private readonly _app: JupyterFrontEnd;
  private readonly _repoSelect: HTMLSelectElement;
  private readonly _branchSelect: HTMLSelectElement;
  private readonly _statusMsg: HTMLDivElement;
  private readonly _commitInput: HTMLTextAreaElement;
  private readonly _tokenInput: HTMLInputElement;
  private readonly _proxyInput: HTMLInputElement;
  private readonly _remoteTargetEl: HTMLDivElement;
  private readonly _stagedEl: HTMLDivElement;
  private readonly _unstagedEl: HTMLDivElement;
  private readonly _untrackedEl: HTMLDivElement;
  private readonly _diffHeader: HTMLDivElement;
  private readonly _diffBody: HTMLPreElement;
  private readonly _logEl: HTMLDivElement;
  private _repos: string[] = [];
  private _currentRepo: string | undefined;
  private _busy = false;
  private _initialized = false;

  constructor(app: JupyterFrontEnd) {
    super();
    this._app = app;
    this.id = "neurodesk-git-panel";
    this.title.icon = GIT_ICON;
    this.title.caption = "Neurodesk Git";
    this.addClass("nd-git-panel");

    this.node.style.cssText =
      "display:flex;flex-direction:column;height:100%;overflow:hidden;font-family:var(--jp-ui-font-family);font-size:12px;color:var(--jp-ui-font-color1);background:var(--jp-layout-color1);";

    const top = document.createElement("div");
    top.style.cssText = "padding:8px 10px;border-bottom:1px solid var(--jp-border-color2);display:flex;flex-direction:column;gap:6px;";

    const headRow = document.createElement("div");
    headRow.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:6px;";
    const title = document.createElement("strong");
    title.style.fontSize = "13px";
    title.textContent = "Git";
    const headBtns = document.createElement("div");
    headBtns.style.cssText = "display:flex;gap:4px;";
    headBtns.append(
      smallBtn("Refresh", "Scan /data for repositories and refresh status", () => void this._refresh(true)),
      smallBtn("Init", "Initialize a new Git repository in /data", () => void this._initRepo()),
      smallBtn("Clone", "Clone a Git repository into /data", () => void this._cloneRepo()),
    );
    headRow.append(title, headBtns);
    top.append(headRow);

    const repoRow = document.createElement("div");
    repoRow.style.cssText = "display:flex;gap:4px;align-items:center;";
    this._repoSelect = document.createElement("select");
    this._repoSelect.setAttribute("aria-label", "Git repository");
    this._repoSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;`;
    this._repoSelect.addEventListener("change", () => {
      if (this._repoSelect.value !== this._currentRepo) {
        // Never carry a session token across different repositories/remotes.
        this._tokenInput.value = "";
      }
      this._currentRepo = this._repoSelect.value;
      void this._refreshRepo();
    });
    repoRow.append(this._repoSelect);
    top.append(repoRow);

    const branchRow = document.createElement("div");
    branchRow.style.cssText = "display:flex;gap:4px;align-items:center;";
    this._branchSelect = document.createElement("select");
    this._branchSelect.setAttribute("aria-label", "Git branch");
    this._branchSelect.style.cssText = `${INPUT_CSS}flex:1;min-width:0;`;
    this._branchSelect.addEventListener("change", () => {
      const target = this._branchSelect.value;
      if (target) void this._switchBranch(target);
    });
    branchRow.append(
      this._branchSelect,
      smallBtn("+ Branch", "Create and switch to a new branch", () => void this._createBranch()),
    );
    top.append(branchRow);

    const remoteRow = document.createElement("div");
    remoteRow.style.cssText = "display:flex;gap:4px;flex-wrap:wrap;";
    remoteRow.append(
      smallBtn("Fetch", "git fetch", () => void this._runRemote("fetch")),
      smallBtn("Pull", "git pull", () => void this._runRemote("pull")),
      smallBtn("Push", "git push", () => void this._runRemote("push")),
    );
    top.append(remoteRow);

    // Session-only auth inputs (kept strictly in memory, never saved to localStorage).
    const authDetails = document.createElement("details");
    authDetails.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);";
    const authSummary = document.createElement("summary");
    authSummary.style.cursor = "pointer";
    authSummary.textContent = "Remote Auth & Proxy (session-only)";
    const authBody = document.createElement("div");
    authBody.style.cssText = "display:flex;flex-direction:column;gap:4px;padding-top:6px;";

    this._remoteTargetEl = document.createElement("div");
    this._remoteTargetEl.style.cssText = "font-size:10px;font-weight:600;color:var(--jp-ui-font-color1);word-break:break-all;";
    this._remoteTargetEl.textContent = "Target remote: (none)";

    this._tokenInput = document.createElement("input");
    this._tokenInput.type = "password";
    this._tokenInput.autocomplete = "off";
    this._tokenInput.placeholder = "Personal Access Token (memory-only)";
    this._tokenInput.style.cssText = INPUT_CSS;

    this._proxyInput = document.createElement("input");
    this._proxyInput.type = "url";
    this._proxyInput.autocomplete = "off";
    this._proxyInput.placeholder = "Trusted CORS proxy URL (optional)";
    this._proxyInput.style.cssText = INPUT_CSS;

    const authNote = document.createElement("div");
    authNote.style.cssText = "font-size:10px;line-height:1.3;";
    authNote.textContent = "Kept in memory only and cleared on repo switch. Tokens are blocked on public and repo-local proxies.";

    authBody.append(this._remoteTargetEl, this._tokenInput, this._proxyInput, authNote);
    authDetails.append(authSummary, authBody);
    top.append(authDetails);

    this._statusMsg = document.createElement("div");
    this._statusMsg.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);white-space:pre-wrap;word-break:break-word;";
    top.append(this._statusMsg);

    const body = document.createElement("div");
    body.style.cssText = "flex:1 1 auto;overflow-y:auto;padding:8px 10px;display:flex;flex-direction:column;gap:10px;";

    // Commit section
    const commitBox = document.createElement("div");
    commitBox.style.cssText = "display:flex;flex-direction:column;gap:5px;";
    this._commitInput = document.createElement("textarea");
    this._commitInput.rows = 2;
    this._commitInput.placeholder = "Commit message…";
    this._commitInput.style.cssText = `${INPUT_CSS}resize:vertical;font-family:var(--jp-ui-font-family);`;
    const commitBtns = document.createElement("div");
    commitBtns.style.cssText = "display:flex;gap:5px;";
    commitBtns.append(
      smallBtn("Commit", "Commit staged changes", () => void this._commit(), true),
      smallBtn("Stage All", "git add -A", () => void this._stageAll()),
    );
    commitBox.append(this._commitInput, commitBtns);
    body.append(commitBox);

    this._stagedEl = document.createElement("div");
    this._unstagedEl = document.createElement("div");
    this._untrackedEl = document.createElement("div");
    body.append(this._stagedEl, this._unstagedEl, this._untrackedEl);

    // Inline unified diff viewer
    const diffWrap = document.createElement("div");
    diffWrap.style.cssText = "border:1px solid var(--jp-border-color2);border-radius:5px;background:var(--jp-layout-color0);overflow:hidden;";
    this._diffHeader = document.createElement("div");
    this._diffHeader.style.cssText = "padding:4px 8px;font-size:11px;font-weight:600;background:var(--jp-layout-color2);border-bottom:1px solid var(--jp-border-color2);";
    this._diffHeader.textContent = "Diff (click a changed file)";
    this._diffBody = document.createElement("pre");
    this._diffBody.style.cssText = "margin:0;padding:6px 8px;max-height:220px;overflow:auto;font-family:var(--jp-code-font-family);font-size:11px;line-height:1.35;";
    diffWrap.append(this._diffHeader, this._diffBody);
    body.append(diffWrap);

    // Commit history
    const logWrap = document.createElement("div");
    logWrap.style.cssText = "display:flex;flex-direction:column;gap:4px;";
    const logTitle = document.createElement("div");
    logTitle.style.cssText = "font-weight:600;font-size:11px;text-transform:uppercase;color:var(--jp-ui-font-color2);";
    logTitle.textContent = "Recent Commits";
    this._logEl = document.createElement("div");
    this._logEl.style.cssText = "display:flex;flex-direction:column;gap:3px;font-family:var(--jp-code-font-family);font-size:11px;";
    logWrap.append(logTitle, this._logEl);
    body.append(logWrap);

    this.node.append(top, body);
  }

  protected override onAfterShow(): void {
    if (!this._initialized) {
      this._initialized = true;
      void this._refresh(true);
    }
  }

  private _sessionEnv(): Record<string, string> | undefined {
    const env: Record<string, string> = {};
    const token = this._tokenInput.value.trim();
    const proxy = this._proxyInput.value.trim();
    if (token) env.GIT_TOKEN = token;
    if (proxy) env.GIT_CORS_PROXY = proxy;
    return Object.keys(env).length ? env : undefined;
  }

  private async _git(argv: string[], cwd: string, env?: Record<string, string>): Promise<{ code: number; out: string }> {
    let out = "";
    const code = await getBridge().git(argv, cwd, (chunk) => {
      out += chunk;
    }, env);
    return { code, out };
  }

  private async _discoverRepos(): Promise<string[]> {
    const bridge = getBridge();
    const found: string[] = [];
    const checkDir = async (rel: string, depth: number) => {
      let entries;
      try {
        entries = await bridge.list(rel);
      } catch {
        return;
      }
      const hasGit = entries.some((e) => e.name === ".git" && e.dir);
      if (hasGit) {
        found.push(rel);
      }
      if (depth >= 2) return;
      for (const e of entries) {
        if (!e.dir || e.name.startsWith(".")) continue;
        await checkDir(e.path, depth + 1);
      }
    };
    await checkDir("", 0);
    return found;
  }

  private async _withLock(fn: () => Promise<void>): Promise<void> {
    if (this._busy) return;
    this._busy = true;
    try {
      await fn();
    } catch (err) {
      this._statusMsg.textContent = errorMessage(err);
    } finally {
      this._busy = false;
    }
  }

  private async _refresh(rescanRepos = false): Promise<void> {
    await this._withLock(async () => {
      if (rescanRepos || !this._repos.length) {
        this._repos = await this._discoverRepos();
      }
      this._repoSelect.replaceChildren();
      if (!this._repos.length) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "No Git repos in /data";
        this._repoSelect.append(opt);
        this._currentRepo = undefined;
        this._branchSelect.replaceChildren();
        this._stagedEl.replaceChildren();
        this._unstagedEl.replaceChildren();
        this._untrackedEl.replaceChildren();
        this._logEl.replaceChildren();
        this._diffHeader.textContent = "Diff";
        this._diffBody.replaceChildren();
        this._statusMsg.textContent = 'Click "Init" or "Clone" to start a Git repository in /data.';
        return;
      }
      if (this._currentRepo === undefined || !this._repos.includes(this._currentRepo)) {
        if (this._currentRepo !== undefined) this._tokenInput.value = "";
        this._currentRepo = this._repos[0];
      }
      for (const repo of this._repos) {
        const opt = document.createElement("option");
        opt.value = repo;
        opt.textContent = repo ? `/data/${repo}` : "/data";
        if (repo === this._currentRepo) opt.selected = true;
        this._repoSelect.append(opt);
      }
      await this._refreshRepoInner();
    });
  }

  private async _refreshRepo(): Promise<void> {
    await this._withLock(() => this._refreshRepoInner());
  }

  private async _refreshRepoInner(): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;

    const [branchRes, statusRes, logRes, remoteRes] = await Promise.all([
      this._git(["branch"], repo),
      this._git(["status", "--porcelain"], repo),
      this._git(["log", "-n", "12", "--oneline"], repo),
      this._git(["remote", "get-url", "origin"], repo),
    ]);

    const originUrl = remoteRes.code === 0 ? remoteRes.out.trim() : "";
    if (originUrl) {
      let hostLabel = originUrl;
      try {
        const parsed = new URL(originUrl);
        hostLabel = `${parsed.host}${parsed.pathname}`;
      } catch {}
      this._remoteTargetEl.textContent = `Target remote (origin): ${hostLabel}`;
    } else {
      this._remoteTargetEl.textContent = "Target remote (origin): none";
    }

    // Branches
    this._branchSelect.replaceChildren();
    const branches = branchRes.out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!branches.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(unborn branch)";
      this._branchSelect.append(opt);
    } else {
      for (const line of branches) {
        const active = line.startsWith("* ");
        const name = active ? line.slice(2).trim() : line;
        const opt = document.createElement("option");
        opt.value = name;
        opt.textContent = active ? `* ${name}` : name;
        if (active) opt.selected = true;
        this._branchSelect.append(opt);
      }
    }

    // Status parsing
    const staged: StatusItem[] = [];
    const unstaged: StatusItem[] = [];
    const untracked: StatusItem[] = [];
    for (const raw of statusRes.out.split(/\r?\n/)) {
      if (raw.length < 4) continue;
      const x = raw[0];
      const y = raw[1];
      let filepath = raw.slice(3);
      if ((x === "R" || x === "C") && filepath.includes(" -> ")) {
        filepath = filepath.split(" -> ").pop() ?? filepath;
      }
      if (x === "?" && y === "?") {
        untracked.push({ path: filepath, code: "?" });
        continue;
      }
      if (x !== " ") staged.push({ path: filepath, code: x });
      if (y !== " ") unstaged.push({ path: filepath, code: y });
    }

    this._renderSection(this._stagedEl, `Staged (${staged.length})`, staged, "staged");
    this._renderSection(this._unstagedEl, `Changes (${unstaged.length})`, unstaged, "unstaged");
    this._renderSection(this._untrackedEl, `Untracked (${untracked.length})`, untracked, "untracked");

    // Recent commits
    this._logEl.replaceChildren();
    const commits = logRes.code === 0 ? logRes.out.split(/\r?\n/).filter(Boolean) : [];
    if (!commits.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--jp-ui-font-color2)";
      empty.textContent = "No commits yet.";
      this._logEl.append(empty);
    } else {
      for (const line of commits) {
        const row = document.createElement("div");
        row.style.cssText = "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;";
        row.title = line;
        row.textContent = line;
        this._logEl.append(row);
      }
    }

    const total = staged.length + unstaged.length + untracked.length;
    this._statusMsg.textContent = total === 0
      ? "Working tree clean."
      : `${staged.length} staged · ${unstaged.length} modified · ${untracked.length} untracked`;
  }

  private _renderSection(
    container: HTMLDivElement,
    heading: string,
    items: StatusItem[],
    kind: "staged" | "unstaged" | "untracked",
  ): void {
    container.replaceChildren();
    const title = document.createElement("div");
    title.style.cssText = "font-weight:600;font-size:11px;text-transform:uppercase;color:var(--jp-ui-font-color2);margin-bottom:3px;";
    title.textContent = heading;
    container.append(title);

    if (!items.length) {
      const none = document.createElement("div");
      none.style.cssText = "font-size:11px;color:var(--jp-ui-font-color2);padding-left:4px;";
      none.textContent = "None";
      container.append(none);
      return;
    }

    for (const item of items) {
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;gap:4px;padding:2px 4px;border-radius:3px;";

      const badge = document.createElement("span");
      badge.style.cssText =
        "font-family:var(--jp-code-font-family);font-size:10px;font-weight:700;width:14px;text-align:center;color:var(--jp-brand-color1);";
      badge.textContent = item.code;

      const label = document.createElement("button");
      label.type = "button";
      label.textContent = item.path;
      label.title = kind === "untracked" ? `Untracked: ${item.path}` : `Show diff for ${item.path}`;
      label.style.cssText =
        "flex:1;min-width:0;text-align:left;background:none;border:none;padding:0;color:var(--jp-ui-font-color1);cursor:pointer;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      label.addEventListener("click", () => {
        if (kind === "untracked") {
          void this._showUntrackedPreview(item.path);
        } else {
          void this._showDiff(item.path, kind === "staged");
        }
      });

      row.append(badge, label);

      if (kind === "staged") {
        row.append(smallBtn("−", `Unstage ${item.path}`, () => void this._unstage(item.path)));
      } else if (kind === "unstaged") {
        row.append(
          smallBtn("+", `Stage ${item.path}`, () => void this._stage(item.path)),
          smallBtn("↶", `Discard changes to ${item.path}`, () => void this._discard(item.path)),
        );
      } else {
        row.append(smallBtn("+", `Stage ${item.path}`, () => void this._stage(item.path)));
      }

      container.append(row);
    }
  }

  private async _showDiff(filepath: string, cached: boolean): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    const args = cached ? ["diff", "--cached", "--", filepath] : ["diff", "--", filepath];
    const { out } = await this._git(args, repo);
    this._diffHeader.textContent = `${cached ? "Staged diff" : "Working diff"}: ${filepath}`;
    this._renderDiffLines(out || "(no diff output)");
  }

  private async _showUntrackedPreview(filepath: string): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    const full = repo ? `${repo}/${filepath}` : filepath;
    try {
      const bytes = await getBridge().read(full);
      const snippet = new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, 8192));
      this._diffHeader.textContent = `Untracked file: ${filepath}`;
      const lines = snippet.split(/\r?\n/).map((l) => `+${l}`).join("\n");
      this._renderDiffLines(lines);
    } catch (err) {
      this._diffHeader.textContent = `Untracked file: ${filepath}`;
      this._renderDiffLines(errorMessage(err));
    }
  }

  private _renderDiffLines(text: string): void {
    this._diffBody.replaceChildren();
    for (const line of text.split(/\r?\n/)) {
      const div = document.createElement("div");
      if (line.startsWith("+") && !line.startsWith("+++")) {
        div.style.color = "#4cc38a";
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        div.style.color = "#ff6b6b";
      } else if (line.startsWith("@@")) {
        div.style.color = "#5aa9ff";
      }
      div.textContent = line;
      this._diffBody.append(div);
    }
  }

  private async _stage(filepath: string): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    await this._withLock(async () => {
      const res = await this._git(["add", "--", filepath], repo);
      if (res.code !== 0) this._statusMsg.textContent = res.out.trim() || `git add failed (${res.code})`;
      await this._refreshRepoInner();
    });
  }

  private async _stageAll(): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    await this._withLock(async () => {
      const res = await this._git(["add", "-A"], repo);
      if (res.code !== 0) this._statusMsg.textContent = res.out.trim() || `git add -A failed (${res.code})`;
      await this._refreshRepoInner();
    });
  }

  private async _unstage(filepath: string): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    await this._withLock(async () => {
      const headCheck = await this._git(["rev-parse", "--verify", "HEAD"], repo);
      const res = headCheck.code === 0
        ? await this._git(["reset", "HEAD", "--", filepath], repo)
        : await this._git(["rm", "--cached", "-f", "--", filepath], repo);
      if (res.code !== 0) this._statusMsg.textContent = res.out.trim() || `Unstage failed (${res.code})`;
      await this._refreshRepoInner();
    });
  }

  private async _discard(filepath: string): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    const confirm = await showDialog({
      title: "Discard Changes?",
      body: `Discard unstaged changes to "${filepath}"? This cannot be undone.`,
      buttons: [Dialog.cancelButton(), Dialog.warnButton({ label: "Discard" })],
    });
    if (!confirm.button.accept) return;
    await this._withLock(async () => {
      const res = await this._git(["checkout", "--", filepath], repo);
      if (res.code !== 0) this._statusMsg.textContent = res.out.trim() || `Discard failed (${res.code})`;
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._refreshRepoInner();
    });
  }

  private async _commit(): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    const msg = this._commitInput.value.trim();
    if (!msg) {
      this._statusMsg.textContent = "Enter a commit message first.";
      return;
    }
    await this._withLock(async () => {
      const res = await this._git(["commit", "-m", msg], repo);
      if (res.code !== 0) {
        this._statusMsg.textContent = res.out.trim() || `git commit failed (${res.code})`;
      } else {
        this._commitInput.value = "";
        this._diffHeader.textContent = "Diff (click a changed file)";
        this._diffBody.replaceChildren();
        await this._refreshRepoInner();
      }
    });
  }

  private async _switchBranch(branch: string): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    await this._withLock(async () => {
      const res = await this._git(["checkout", branch], repo);
      if (res.code !== 0) {
        void showErrorMessage("Git Checkout Failed", res.out.trim() || `git checkout ${branch} failed`);
      }
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._refreshRepoInner();
    });
  }

  private async _createBranch(): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    const reply = await InputDialog.getText({
      title: "Create New Branch",
      label: "Branch name",
      placeholder: "feature/my-analysis",
    });
    if (!reply.button.accept || !reply.value?.trim()) return;
    const name = reply.value.trim();
    await this._withLock(async () => {
      const res = await this._git(["checkout", "-b", name], repo);
      if (res.code !== 0) {
        void showErrorMessage("Create Branch Failed", res.out.trim() || `git checkout -b ${name} failed`);
      }
      await this._refreshRepoInner();
    });
  }

  private async _initRepo(): Promise<void> {
    const reply = await InputDialog.getText({
      title: "Initialize Git Repository",
      label: "Directory inside /data (leave blank for /data root)",
      placeholder: "my-project",
    });
    if (!reply.button.accept) return;
    const target = (reply.value ?? "").trim().replace(/^\/+|\/+$/g, "");
    await this._withLock(async () => {
      if (target) {
        try {
          await getBridge().mkdir(target);
        } catch {}
      }
      const res = await this._git(["init"], target);
      if (res.code !== 0) {
        void showErrorMessage("Git Init Failed", res.out.trim() || `git init failed`);
        return;
      }
      this._currentRepo = target;
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
    });
    await this._refresh(true);
  }

  private async _cloneRepo(): Promise<void> {
    await this._app.commands.execute("neurodesk:git-clone");
    await this._refresh(true);
  }

  private async _runRemote(op: "fetch" | "pull" | "push"): Promise<void> {
    const repo = this._currentRepo;
    if (repo === undefined) return;
    await this._withLock(async () => {
      this._statusMsg.textContent = `Running git ${op}…`;
      const res = await this._git([op], repo, this._sessionEnv());
      await this._app.commands.execute("filebrowser:refresh").catch(() => {});
      await this._refreshRepoInner();
      if (res.code !== 0) {
        this._statusMsg.textContent = res.out.trim() || `git ${op} failed (${res.code})`;
      } else if (res.out.trim()) {
        this._statusMsg.textContent = res.out.trim();
      }
    });
  }
}

export const neurodeskGitPlugin: JupyterFrontEndPlugin<void> = {
  id: "@neurodesk/jupyterlite-extension:git-sidebar",
  description: "Adds a visual Git sidebar backed by Neurodesk's browser Git engine.",
  autoStart: true,
  activate: (app: JupyterFrontEnd) => {
    const panel = new NeurodeskGitPanel(app);
    app.shell.add(panel, "left", { rank: 360 });
  },
};
