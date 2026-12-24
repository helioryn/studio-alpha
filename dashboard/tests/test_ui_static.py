"""Static-CSP, accessibility, shell-invariant and JS-logic tests for the Studio Dashboard plugin shell UI."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "studiodashboard" / "static"
PLUGINS = ROOT / "studiodashboard" / "plugins"
PLUGIN_IDS = ["status", "activity", "releases", "ask", "decisions", "actions", "settings", "floor", "usage", "drip"]


def _read(name: str) -> str:
    return (STATIC / name).read_text(encoding="utf-8")


def _all_js() -> dict[str, str]:
    files = {p.name: p.read_text(encoding="utf-8") for p in sorted(STATIC.glob("*.js"))}
    for plugin in PLUGIN_IDS:
        for path in sorted((PLUGINS / plugin / "static").glob("*.js")):
            files[f"{plugin}/{path.name}"] = path.read_text(encoding="utf-8")
    return files


def _all_css() -> dict[str, str]:
    files = {p.name: p.read_text(encoding="utf-8") for p in sorted(STATIC.glob("*.css"))}
    for plugin in PLUGIN_IDS:
        for path in sorted((PLUGINS / plugin / "static").glob("*.css")):
            files[f"{plugin}/{path.name}"] = path.read_text(encoding="utf-8")
    return files


def _luminance(hex_colour: str) -> float:
    value = hex_colour.lstrip("#")
    channels = [int(value[i : i + 2], 16) / 255 for i in (0, 2, 4)]
    lin = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def contrast_ratio(fg: str, bg: str) -> float:
    a, b = _luminance(fg), _luminance(bg)
    hi, lo = max(a, b), min(a, b)
    return (hi + 0.05) / (lo + 0.05)


class StaticCspAudit(unittest.TestCase):
    def test_no_inline_scripts_or_styles_in_html(self):
        html = _read("index.html")
        self.assertEqual(re.findall(r"<script(?![^>]*\bsrc=)[^>]*>", html, re.I), [], "inline <script> found")
        self.assertEqual(re.findall(r"<style\b", html, re.I), [], "inline <style> found")
        self.assertEqual(re.findall(r"\sstyle\s*=", html, re.I), [], 'inline style="..." attribute found')
        self.assertEqual(re.findall(r"\son[a-z]+\s*=", html, re.I), [], "inline event handler found")
        self.assertNotIn("javascript:", html.lower())

    def test_no_inline_styles_or_eval_in_any_js(self):
        for name, js in _all_js().items():
            with self.subTest(file=name):
                self.assertEqual(re.findall(r"\.style\b", js), [], ".style mutation is not CSP-safe here")
                self.assertEqual(re.findall(r"setAttribute\(\s*[\"']style[\"']", js), [])
                self.assertEqual(re.findall(r"\beval\s*\(", js), [])
                self.assertNotIn("new Function", js)
                self.assertNotIn("innerHTML", js)
                self.assertNotIn("document.write", js)
                self.assertNotIn("insertAdjacentHTML", js)
                # Only the SVG namespace URI is allowed as an http:// literal in JS.
                external = [u for u in re.findall(r"https?://[^\s\"']+", js) if u != "http://www.w3.org/2000/svg"]
                self.assertEqual(external, [], "unexpected external URL literal in JS")

    def test_no_external_assets_or_fonts_anywhere(self):
        html = _read("index.html")
        self.assertNotIn("http://", html)
        self.assertNotIn("https://", html)
        for name, css in _all_css().items():
            with self.subTest(file=name):
                self.assertNotIn("http://", css)
                self.assertNotIn("https://", css)
                self.assertNotIn("//cdn", css)
                self.assertNotIn("@import", css)
                self.assertNotIn("url(", css)
                self.assertNotIn("fonts.googleapis", css)
                self.assertNotIn("@font-face", css)

    def test_index_shell_hooks_and_assets(self):
        html = _read("index.html")
        for asset in ("/styles.css", "/core.js", "/app.js", "/favicon.svg"):
            self.assertIn(asset, html)
        # No hardcoded fallback nav buttons: nav is generated from GET /api/plugins manifests.
        self.assertIsNone(re.search(r"<button[^>]*data-panel=", html), "legacy data-panel placeholder buttons must be gone")
        self.assertIn('id="nav-desktop" class="tabs" aria-label="Panels"', html)
        self.assertIn("Studio Dashboard", html)
        for hook in ('id="nav-desktop"', 'id="nav-bottom"', 'id="pane"', 'id="modal-root"', 'id="toasts"', 'id="live-region"'):
            self.assertIn(hook, html)
        self.assertIn('aria-live="polite"', html)
        for banned in ("hearth", "lantern", "book-path", "The Road", ">Road<", "Waypoints", "Constellation", "Terrain</h2>", ">Threads<", "Nerd mode", "release journey"):
            self.assertNotIn(banned, html)

    def test_shell_has_no_feature_specific_code(self):
        shell = _read("app.js")
        # Registry + generic refresh only; no feature plugin endpoints or panel copy in the shell.
        for banned in (
            "/api/plugins/status", "/api/plugins/ask", "/api/plugins/decisions", "/api/plugins/releases",
            "/api/plugins/actions", "/api/plugins/settings", "/api/plugins/activity",
            "Your move", "Checks", "Ask the Master", "presence-title", "Demo releases",
        ):
            self.assertNotIn(banned, shell, f"shell must not contain feature code: {banned}")
        self.assertIn('"/api/plugins"', shell)
        self.assertIn("/api/refresh", shell)
        self.assertIn("createPanel", shell)
        # Dynamic panel modules are loaded from the manifest's static_base.
        self.assertIn("staticBase + \"panel.js\"", shell)
        # Dead constants / duplicate primary list removed; primary ids come from core.
        self.assertNotIn("CORE_COMPAT_ROUTES", shell)
        self.assertNotIn("PRIMARY_IDS = [", shell)
        self.assertIn("C.PRIMARY_IDS", shell)
        # Compatibility routes referenced in the header comment only (existing server test expects these bytes).
        self.assertIn("/api/status", shell)
        self.assertIn("/api/releases", shell)
        # Panels are unmounted on route change and the More sheet traps focus / removes its key listener.
        self.assertIn("teardownPanel", shell)
        self.assertIn("instance.unmount", shell)
        self.assertIn("sheetKeyHandler", shell)
        self.assertIn('removeEventListener("keydown", state.sheetKeyHandler)', shell)

    def test_every_plugin_ships_a_manifest_and_self_contained_panel(self):
        for plugin in PLUGIN_IDS:
            with self.subTest(plugin=plugin):
                manifest = json.loads((PLUGINS / plugin / "plugin.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest["id"], plugin)
                self.assertIn("nav", manifest)
                panel = PLUGINS / plugin / "static" / "panel.js"
                self.assertTrue(panel.is_file(), f"{plugin} panel.js missing")
                source = panel.read_text(encoding="utf-8")
                self.assertIn("export function createPanel", source)
                self.assertIn("mount(", source)
                # Panels talk to the API through the shared ui.api client, never raw fetch/XHR.
                self.assertNotIn("fetch(", source)
                self.assertNotIn("XMLHttpRequest", source)
        # Plugins use namespaced routes (or the documented core compatibility routes).
        self.assertIn("/api/plugins/status/status", _all_js()["status/panel.js"])
        self.assertIn("/api/plugins/decisions", _all_js()["status/panel.js"])
        self.assertIn("/api/plugins/ask/thread", _all_js()["ask/panel.js"])
        self.assertIn("/api/plugins/ask/messages", _all_js()["ask/panel.js"])
        self.assertIn("/api/plugins/actions/radar-sweep", _all_js()["actions/panel.js"])
        self.assertIn("/api/plugins/settings/overview", _all_js()["settings/panel.js"])
        self.assertIn("/api/plugins/settings/settings", _all_js()["settings/panel.js"])
        self.assertIn("/api/plugins/activity/activity", _all_js()["activity/panel.js"])
        self.assertIn("/api/plugins/releases/stats", _all_js()["releases/panel.js"])
        self.assertIn("/api/plugins/floor/feed", _all_js()["floor/panel.js"])
        self.assertIn("/api/plugins/floor", _all_js()["floor/panel.js"])
        self.assertIn("/api/plugins/usage?window=", _all_js()["usage/panel.js"])
        self.assertIn("/api/plugins/floor/feed", _all_js()["drip/panel.js"])
        self.assertIn("/api/plugins/status/status", _all_js()["drip/panel.js"])

    def test_plugins_nav_primary_policy_and_manifest_driven(self):
        core = _read("core.js")
        self.assertIn("PRIMARY_IDS", core)
        self.assertIn('["status", "releases", "ask"]', core)
        shell = _read("app.js")
        self.assertIn("C.shellModel(", shell)
        self.assertIn("C.resolveRoute(", shell)
        # Shell renders labels/icons from manifest fields, not hardcoded plugin labels.
        self.assertIn("plugin.label", shell)
        self.assertIn("plugin.icon", shell)


class DesignSystemChecks(unittest.TestCase):
    def test_tokens_defined_before_use(self):
        css = _read("styles.css")
        defined = set(re.findall(r"(--[a-z0-9-]+)\s*:", css))
        used = set()
        for source in _all_css().values():
            used |= set(re.findall(r"var\((--[a-z0-9-]+)", source))
        self.assertEqual(sorted(used - defined), [], "CSS custom properties used but not defined")
        for token in ("--ink-900", "--text", "--amber", "--ember", "--font-serif", "--sp-4", "--r-lg", "--shadow-card", "--dur-med", "--ease-out", "--touch"):
            self.assertIn(token, defined)

    def test_status_surface_tokens_match_house_guide(self):
        css = _read("styles.css")
        root = css.split(":root {", 1)[1].split("}", 1)[0]
        tokens = {m.group(1): m.group(2).strip() for m in re.finditer(r"(--[a-z0-9-]+):\s*([^;]+);", root)}
        expected = {
            "--good-bg": "#10261c", "--good-line": "#2b5c44", "--good-text": "#a6ebc6", "--good-title": "#d6f7e8",
            "--warn-bg": "#2a1f0d", "--warn-line": "#6b4e1c", "--warn-text": "#ffd488", "--warn-title": "#ffe8bf",
            "--warn-banner": "#1e180d",
            "--bad-bg": "#2c1715", "--bad-line": "#6e3029", "--bad-text": "#ffb1a6", "--bad-title": "#ffd9d2",
            "--bad-banner": "#201312",
            "--info-bg": "#152938", "--info-line": "#274a63", "--info-text": "#b5dbf5",
            "--cat-docs": "#c9bda6", "--cat-release": "#63c7c0", "--cat-deps": "#8fa3b8", "--cat-other": "#7d8a92",
            "--on-amber": "#1b1204",
        }
        for token, value in expected.items():
            with self.subTest(token=token):
                self.assertEqual(tokens.get(token), value)

    def test_no_raw_status_surface_literals_outside_root_tokens(self):
        css = _read("styles.css")
        root_block = css.split(":root {", 1)[1].split("}", 1)[0]
        body = css.replace(root_block, "", 1).lower()
        literals = {
            "#10261c", "#2b5c44", "#a6ebc6", "#d6f7e8",
            "#2a1f0d", "#6b4e1c", "#ffd488", "#ffe8bf", "#1e180d",
            "#2c1715", "#6e3029", "#ffb1a6", "#ffd9d2", "#201312",
            "#152938", "#274a63", "#b5dbf5",
            "#c9bda6", "#63c7c0", "#8fa3b8", "#7d8a92",
            "#1b1204", "#ffd07a", "#86d9ae",
        }
        for name, source in _all_css().items():
            text = body if name == "styles.css" else source.lower()
            found = sorted(h for h in literals if h in text)
            with self.subTest(file=name):
                self.assertEqual(found, [], f"raw status/surface literals should use :root tokens: {found}")

    def test_status_token_triplets_have_aa_contrast(self):
        css = _read("styles.css")
        root = css.split(":root {", 1)[1].split("}", 1)[0]
        tokens = {m.group(1): m.group(2) for m in re.finditer(r"(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;", root)}
        pairs = [
            ("--good-text", "--good-bg", "good text on good tint"),
            ("--good-title", "--good-bg", "good title on good tint"),
            ("--warn-text", "--warn-bg", "warn text on warn tint"),
            ("--warn-title", "--warn-bg", "warn title on warn tint"),
            ("--amber-bright", "--warn-banner", "warn banner text on warn banner"),
            ("--bad-text", "--bad-bg", "bad text on bad tint"),
            ("--bad-title", "--bad-bg", "bad title on bad tint"),
            ("--ember-bright", "--bad-banner", "error banner text on error banner"),
            ("--info-text", "--info-bg", "info text on info tint"),
            ("--on-amber", "--amber", "dark text on amber button"),
        ]
        for fg, bg, label in pairs:
            with self.subTest(pair=label):
                self.assertIn(fg, tokens)
                self.assertIn(bg, tokens)
                self.assertGreaterEqual(contrast_ratio(tokens[fg], tokens[bg]), 4.5, f"{label}: {tokens[fg]} on {tokens[bg]}")

    def test_reduced_motion_rules_present(self):
        css = _read("styles.css")
        self.assertIn("@media (prefers-reduced-motion: reduce)", css)
        reduced_block = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertIn("animation: none", reduced_block)
        self.assertIn(".flame .flame-shape", reduced_block)
        all_js = "\n".join(_all_js().values())
        self.assertIn("prefers-reduced-motion: reduce", all_js)
        self.assertIn("matchMedia", all_js)

    def test_your_move_is_vertical_expandable_cards_not_a_swipe_deck(self):
        js = _read("yourmove.js")
        css = _read("styles.css")
        html = _read("index.html")
        for gone in ("moves-deck", "moves-prev", "moves-next", "moves-nav", "deck-nav", "scroll-snap-type: x mandatory"):
            self.assertNotIn(gone, html + js + css)
        self.assertIn('"moves-list"', js)
        self.assertIn("move-toggle", js)
        self.assertIn("aria-expanded", js)
        self.assertIn(".moves-list", css)
        self.assertIn("grid-template-columns: repeat(2, minmax(0, 1fr))", css)
        # Every decision card starts collapsed (expandedId starts null).
        self.assertIn("expandedId: null", js)
        # Decisions flow wires approve/deny/reply/later + revise and confirm step.
        self.assertIn("revise,", js)
        self.assertIn("decision-confirm", js)
        self.assertIn("C.validateDecisionInput", js)
        for action in ("approve", "deny", "reply", "later"):
            self.assertIn(action, _read("core.js"))

    def test_focus_visible_and_touch_targets(self):
        css = _read("styles.css")
        self.assertIn(":focus-visible", css)
        self.assertRegex(css, r"--touch:\s*44px")
        mobile_block = css.split("@media (max-width: 760px)", 1)[1]
        self.assertIn(".bottombar", mobile_block)
        self.assertIn("min-height: 52px", mobile_block)
        # Desktop nav tabs are touch-sized too (review follow-up).
        tab_block = css.split(".tab {", 1)[1].split("}", 1)[0]
        self.assertIn("min-height: var(--touch)", tab_block)
        self.assertNotIn("min-height: 38px", css)
        # Shared controls use the 44px token.
        self.assertIn("min-height: var(--touch)", css.split(".btn-ui {", 1)[1].split("}", 1)[0])
        self.assertIn("min-height: var(--touch)", css.split(".input, .textarea, .select {", 1)[1].split("}", 1)[0])

    def test_chat_panel_states_and_controls(self):
        ask = _all_js()["ask/panel.js"]
        for needle in ("/api/plugins/ask/thread", "/api/plugins/ask/messages", "/stop", "chat-new-btn", "chat-stop", "aria-live", "queue_full", "new messages", "Shift+Enter", "chat-empty", "chat-note"):
            self.assertIn(needle, ask)
        # Composer can send while a reply is running (no lock); stop button on queued/running replies.
        self.assertIn("view.status === \"queued\" || view.status === \"running\"", ask)
        self.assertIn("C.chatCanSend", ask)
        # Reviewer round 2: bubble body is rebuilt from chatBubbleModel (streamed text shown, no stacking spinners).
        self.assertIn("ui.clear(entry.textEl)", ask)
        self.assertIn("C.chatBubbleModel(view)", ask)
        # Initial load failure renders the error + Retry before the !loaded guard; chip isn't stuck on Loading.
        self.assertIn("if (st.loadError)", ask)
        self.assertLess(ask.index("if (st.loadError)"), ask.index("if (!st.loaded) return;"))
        self.assertIn("retryInitialLoad", ask)
        self.assertIn('setChip("Thread unavailable"', ask)
        # Delta polling with ?since= + mergeMessages; full fetch on first load / after stop.
        self.assertIn("C.chatPollSince(", ask)
        self.assertIn("?since=", ask)
        self.assertIn("C.mergeMessages(", ask)
        self.assertIn("loadThread({ full: true })", ask)
        self.assertIn("opts.delta", ask)

    def test_review_followup_round2_fixes(self):
        js = _all_js()
        status = js["status/panel.js"]
        settings = js["settings/panel.js"]
        yourmove = _read("yourmove.js")
        # Status read-only Your move refreshes when the ledger's Waiting-on-owner table changes.
        self.assertIn("C.movesSignature(", status)
        self.assertIn("movesReadonlySig", status)
        # Settings Retry removes the stale load-error card.
        self.assertIn("removeLoadErrorCard", settings)
        self.assertLess(settings.index("removeLoadErrorCard();", settings.index("async function loadAll")), settings.index("try {", settings.index("async function loadAll")))
        # Global refresh on Settings keeps an unsaved draft.
        self.assertIn("hasUnsavedChanges()", settings)
        self.assertIn("Unsaved changes kept", settings)
        # Your-move empty state is reset on every render (cards appearing after empty hide it).
        render_body = yourmove.split("function render() {", 1)[1].split("if (st.loadError)", 1)[0]
        self.assertIn("empty.hidden = true", render_body)
        # Poll failures are surfaced subtly on status/activity/releases.
        for name, needle in (("status/panel.js", "Could not refresh Studio status"), ("activity/panel.js", "Could not refresh activity"), ("releases/panel.js", "Could not refresh release stats")):
            self.assertIn(needle, js[name])
            self.assertIn("firstFail", js[name])

    def test_decisions_panel_and_settings_panel_states(self):
        settings = _all_js()["settings/panel.js"]
        for needle in ("Plugins", "Ask model", "Studio agent", "Cache TTL", "Capabilities", "Permissions", "Health checks", "Recent audit", "Config", "Access", "settingsErrorText", "reloadRegistry"):
            self.assertIn(needle, settings)
        # Model section: Auto default vs manual picker, refresh, model groups + free badges.
        for needle in ("OpenCode default (recommended)", "Choose a model", "Refresh models", "/api/plugins/settings/models", "modelGroups", "OpenCode default:", "Use Auto instead"):
            self.assertIn(needle, settings)
        settings_css = _all_css()["settings/panel.css"]
        for needle in (".model-mode-option", ".model-option", ".model-chain", "min-height: var(--touch)", "prefers-reduced-motion: reduce"):
            self.assertIn(needle, settings_css)
        self.assertIn("validateSettingsPayload", settings)
        self.assertIn("cannot_disable_core", _read("core.js"))
        # Secrets are never rendered: no direct env dump; config/env comes redacted from the overview endpoint.
        self.assertNotIn("DASH_PIN", settings)
        self.assertNotIn("process.env", settings)
        actions = _all_js()["actions/panel.js"]
        for needle in ("radar-sweep", "sitrep", "retry-ci", "/audit", "ctx.confirm(", "parseRunId", "allowedRepos"):
            self.assertIn(needle, actions)
        activity = _all_js()["activity/panel.js"]
        for needle in ("sweeps_recent", "decisions_recent", "audit_recent", "active_tasks", "sources"):
            self.assertIn(needle, activity)

    def test_review_followup_fixes_preserved(self):
        css = _read("styles.css")
        all_js = "\n".join(_all_js().values())
        # Green is steady: the release flare never animates the green presence card.
        self.assertIn('.presence.is-flaring:not([data-presence="green"])', css)
        self.assertIn('dataset.presence === "green"', all_js)
        # Partial/unavailable checks styling + copy.
        self.assertIn(".checks-repo.is-unavailable", css)
        self.assertIn("Checks partial —", _read("core.js"))
        # Releases panel uses generic README facts (no product-specific metrics).
        self.assertIn("README facts", _all_js()["releases/panel.js"])
        self.assertNotIn("Translations", _all_js()["releases/panel.js"])
        self.assertNotIn("Verses", _all_js()["releases/panel.js"])
        # issues.by_label guarded in full tables.
        self.assertNotIn("issues.by_label.bug", all_js)
        self.assertIn("issues.by_label || {}", all_js)
        self.assertIn("(issueLabels.bug || 0)", all_js)
        # Presence/checks state changes are announced politely.
        self.assertIn("lastPresenceKey", all_js)
        self.assertIn('"Studio status: "', all_js)

    def test_aa_contrast_for_token_pairs(self):
        pairs = [
            ("#f3ecdf", "#0b0d0f", "body text on ink-900"),
            ("#f3ecdf", "#13171b", "body text on ink-800"),
            ("#d6cbb9", "#0f1215", "secondary text on ink-850"),
            ("#b7ac99", "#0f1215", "muted text on ink-850"),
            ("#9a8f7d", "#0f1215", "dim text on ink-850"),
            ("#ffd07a", "#0f1215", "amber-bright link on ink-850"),
            ("#ffab9e", "#13171b", "ember-bright error on ink-800"),
            ("#86d9ae", "#0f1215", "sage success on ink-850"),
            ("#1b1204", "#f2a93b", "dark text on amber button"),
            ("#ffd488", "#35270f", "amber risk chip"),
            ("#ffb1a6", "#3a1a16", "red risk chip"),
            ("#a6ebc6", "#123024", "green risk chip"),
            ("#b5dbf5", "#152938", "question risk chip"),
            ("#a6ebc6", "#13171b", "all-green heading on ink-800"),
            ("#a6ebc6", "#0f1215", "green on ink-850"),
            ("#a6ebc6", "#10261c", "green checks line on green tint"),
            ("#d6f7e8", "#10261c", "green check-chip name"),
            ("#ffd488", "#2a1f0d", "running check-chip"),
            ("#ffb1a6", "#2c1715", "failing check-chip"),
            ("#ffd9d2", "#2c1715", "failing check-chip name"),
            ("#ffe8bf", "#2a1f0d", "running check-chip name"),
            # chat bubbles, forms, buttons, toasts
            ("#ffe8bf", "#2a1f0d", "owner chat bubble text"),
            ("#f3ecdf", "#1e242a", "master chat bubble text on ink-750"),
            ("#f3ecdf", "#0b0d0f", "input text on ink-900"),
            ("#b7ac99", "#0b0d0f", "input placeholder/muted on ink-900"),
            ("#a6ebc6", "#10261c", "tone-good button text"),
            ("#ffb1a6", "#2c1715", "tone-bad button text"),
            ("#ffd488", "#2a1f0d", "tone-amber button text"),
            ("#b5dbf5", "#152938", "tone-sky button text"),
            ("#ffb1a6", "#2c1715", "chat error box"),
            ("#d6f7e8", "#10261c", "toast good text"),
            ("#ffe8bf", "#2a1f0d", "toast amber text"),
            ("#ffd9d2", "#2c1715", "toast bad text"),
            ("#a6ebc6", "#10261c", "perm method good"),
            ("#ffd488", "#2a1f0d", "perm method POST"),
            # The Floor: node states, status chip, summary pills, sheet text
            ("#ffd07a", "#2a1f0d", "floor working pill"),
            ("#c3aef4", "#221c31", "floor blocked pill"),
            ("#ffb1a6", "#2c1715", "floor error pill"),
            ("#ffd07a", "#0e1418", "floor working state on node"),
            ("#c3aef4", "#0e1418", "floor blocked state on node"),
            ("#ffb1a6", "#0e1418", "floor error state on node"),
            ("#d5d0c8", "#0e1418", "floor unknown state on node"),
            ("#b7ac99", "#0e1418", "floor idle state on node"),
            ("#f3ecdf", "#0e1418", "floor name text on node"),
            ("#d6cbb9", "#0e1418", "floor activity text on node"),
            ("#a6ebc6", "#10261c", "floor status chip live"),
            ("#ffd488", "#2a1f0d", "floor status chip partial"),
            ("#ffb1a6", "#2c1715", "floor status chip unavailable"),
            ("#b7ac99", "#0b0d0f", "floor updated/muted on ink-900"),
            ("#b7ac99", "#13171b", "floor muted on ink-800 sheet"),
            # Floor task/project + waiting/waiting-pill pairs
            ("#ffd07a", "#0e1418", "floor waiting state on node"),
            ("#ffd07a", "#2a1f0d", "floor waiting pill"),
            ("#f3ecdf", "#0e1418", "floor task id on node"),
            ("#d6cbb9", "#0e1418", "floor task title on node"),
            ("#d6cbb9", "#0f1215", "floor project chip on ink-850"),
            ("#b7ac99", "#0f1215", "floor sheet source note on ink-850"),
            ("#f3ecdf", "#0f1215", "floor sheet task title on ink-850"),
            # Floor calm empty card + quota hint
            ("#f3ecdf", "#13171b", "floor calm title on ink-800"),
            ("#d6cbb9", "#13171b", "floor calm subline on ink-800"),
            ("#b7ac99", "#0f1215", "floor calm counts on ink-850"),
            ("#d6cbb9", "#13171b", "floor calm link on ink-800"),
            ("#ffd488", "#2a1f0d", "floor calm quota line on warning tint"),
            # Floor Tasks rail (rail ink-850/ink-900, hover row ink-800, chips, dots, sheet)
            ("#f3ecdf", "#0f1215", "floor task title on rail ink-850"),
            ("#f3ecdf", "#13171b", "floor task title on hover row ink-800"),
            ("#f3ecdf", "#0b0d0f", "floor rail sheet title on ink-900"),
            ("#d6cbb9", "#0f1215", "floor task chip/id on rail ink-850"),
            ("#d6cbb9", "#13171b", "floor task chip on hover row ink-800"),
            ("#d6cbb9", "#0b0d0f", "floor rail total on ink-900"),
            ("#b7ac99", "#0f1215", "floor task status/meta on rail ink-850"),
            ("#b7ac99", "#0b0d0f", "floor task status/foot on rail ink-900"),
            ("#b7ac99", "#13171b", "floor task status on hover row ink-800"),
            ("#9a8f7d", "#0f1215", "floor task owner/group count on rail ink-850"),
            ("#9a8f7d", "#13171b", "floor task owner on hover row ink-800"),
            ("#9a8f7d", "#0b0d0f", "floor rail foot on ink-900"),
            ("#ffd07a", "#0f1215", "floor rail toggle icon/running mark on ink-850"),
            ("#ffd07a", "#13171b", "floor rail toggle icon on hover ink-800"),
            # Floor resting roster orb + strip + sheet
            ("#b7ac99", "#080c0e", "floor roster heading on field"),
            ("#b7ac99", "#0f1215", "floor roster title/count on ink-850"),
            ("#d6cbb9", "#0f1215", "floor roster name on ink-850"),
            ("#5fd4f4", "#13171b", "floor viz cyan on ink-800"),
            ("#5fd4f4", "#0b0d0f", "floor viz cyan on ink-900"),
            ("#b7ac99", "#13171b", "floor resting state chip on ink-800"),
            ("#d6cbb9", "#13171b", "floor sheet roster line on ink-800"),
            ("#b7ac99", "#0f1215", "floor sheet subhead on ink-850"),
            # Usage & Optimizations: KPIs, cache block, rows, ledger, banners + status chips
            ("#f3ecdf", "#13171b", "usage KPI value on ink-800"),
            ("#ffd07a", "#0f1215", "usage cost value on ink-850"),
            ("#b7ac99", "#13171b", "usage muted on ink-800"),
            ("#9a8f7d", "#13171b", "usage dim on ink-800"),
            ("#d6cbb9", "#0f1215", "usage secondary on ink-850"),
            ("#d6cbb9", "#1e242a", "usage secondary on ink-750"),
            ("#ffab9e", "#0f1215", "usage failed count on ink-850"),
            ("#ffd07a", "#0f1215", "usage row/session cost on ink-850"),
            ("#f2a93b", "#0b0d0f", "usage kicker amber on ink-900"),
            ("#ffe8bf", "#1e242a", "usage optimizations delta on ink-750"),
            ("#ffd488", "#2a1f0d", "usage estimated chip on amber tint"),
            ("#a6ebc6", "#10261c", "usage live chip on green tint"),
            ("#ffd488", "#2a1f0d", "usage degraded chip on amber tint"),
            ("#ffb1a6", "#2c1715", "usage unavailable chip on red tint"),
            ("#ffd488", "#1e180d", "usage degraded banner text"),
            ("#ffab9e", "#201312", "usage error banner text"),
            ("#b7ac99", "#0f1215", "usage empty note on ink-850"),
            ("#9a8f7d", "#0f1215", "usage foot text on ink-850"),
            # IV / The Drip: HUD text, chips, bag label, identity glyphs
            ("#f3ecdf", "#080a0b", "iv body text on ink-950"),
            ("#d6cbb9", "#0b0d0f", "iv secondary text on ink-900"),
            ("#b7ac99", "#080a0b", "iv units/labels on ink-950"),
            ("#9a8f7d", "#080a0b", "iv kicker/dim on ink-950"),
            ("#f2a93b", "#080a0b", "iv amber LED on ink-950"),
            ("#ffd07a", "#080a0b", "iv RATE value on ink-950"),
            ("#ffab9e", "#080a0b", "iv BAG value on ink-950"),
            ("#ffab9e", "#0f1215", "iv BAG value on ink-850"),
            ("#1b1204", "#f2a93b", "iv primary button ink on amber"),
            ("#ffd488", "#2a1f0d", "iv waiting chip on warn tint"),
            ("#a6ebc6", "#10261c", "iv working/Done chip on good tint"),
            ("#ffb1a6", "#2c1715", "iv blocked/quota chip on bad tint"),
            ("#ffd9d2", "#2c1715", "iv blocked banner title on bad tint"),
            ("#ff7a6e", "#080a0b", "iv blood-300 alert rim on ink-950"),
            ("#ffd9cf", "#080a0b", "iv blood-100 highlight on ink-950"),
            ("#fffdf8", "#c22436", "white on blood-500"),
            ("#fffdf8", "#7c1422", "white on blood-700"),
            ("#1f1c16", "#efe6d4", "iv paper ink on paper IV label"),
            ("#080a0b", "#ff8a4c", "glyph on Ember orb"),
            ("#080a0b", "#c792ea", "glyph on Chief orb"),
            ("#080a0b", "#4f8cff", "glyph on Engineer orb"),
            ("#080a0b", "#3fb6a8", "glyph on Webmaster orb"),
            ("#080a0b", "#e879a6", "glyph on UI/UX orb"),
            ("#080a0b", "#f2a93b", "glyph on Reviewer orb"),
            ("#080a0b", "#86d9ae", "glyph on Radar orb"),
            ("#080a0b", "#5fd4f4", "glyph on Viz orb"),
            ("#080a0b", "#9a8f7d", "glyph on stone orb"),
        ]
        for fg, bg, label in pairs:
            with self.subTest(pair=label):
                self.assertGreaterEqual(contrast_ratio(fg, bg), 4.5, f"{label}: {fg} on {bg}")

    def test_colour_is_never_the_only_signal(self):
        js = "\n".join(_all_js().values())
        for needle in ('"risk-chip"', "CI ", "presence-sentence", "presence-title"):
            self.assertIn(needle, js)
        self.assertIn("aria-current", _read("app.js"))

    def test_node_tests_are_portable(self):
        pkg = ROOT / "tests" / "js" / "package.json"
        self.assertTrue(pkg.is_file())
        self.assertEqual(json.loads(pkg.read_text(encoding="utf-8")).get("type"), "commonjs")
        test_js = (ROOT / "tests" / "js" / "core.test.mjs").read_text(encoding="utf-8")
        self.assertIn("new Function(", test_js)
        self.assertNotIn("createRequire", test_js)
        floor_js = (ROOT / "tests" / "js" / "floor.test.mjs").read_text(encoding="utf-8")
        self.assertIn("new Function(", floor_js)
        self.assertNotIn("createRequire", floor_js)
        usage_js = (ROOT / "tests" / "js" / "usage.test.mjs").read_text(encoding="utf-8")
        self.assertIn("new Function(", usage_js)
        self.assertNotIn("createRequire", usage_js)
        drip_js = (ROOT / "tests" / "js" / "drip.test.mjs").read_text(encoding="utf-8")
        self.assertIn("new Function(", drip_js)
        self.assertNotIn("createRequire", drip_js)

    def test_the_floor_panel_contract_and_states(self):
        floor = _all_js()["floor/panel.js"]
        model = _all_js()["floor/floor-model.js"]
        css = _all_css()["floor/panel.css"]
        # Feed transport: snapshot + incremental feed by revision, 30s snapshot reconcile, reset + recovery refetch.
        for needle in (
            "/api/plugins/floor", "/api/plugins/floor/feed?since=", "reset", "poll", "removed",
            "applyFeed", "applySnapshot", "tickStreams", "drainStreams", "prefers-reduced-motion: reduce",
            "matchMedia", "aria-modal", "floor-sheet", "floor-orb-pulse", "floor-cursor", "parent_id",
        ):
            self.assertIn(needle, floor + "\n" + model)
        # No raw fetch / inline styles (the shared ui.api client is the only network path).
        self.assertIn("ui.api.get", floor)
        for token in ("floor-field", "floor-node-bg", "floor-edge-active", "floor-blocked", "floor-col-ember"):
            self.assertIn("--" + token + ":", _read("styles.css"))
        # Reduced motion + phone list + desktop graph are styled.
        self.assertIn("@media (prefers-reduced-motion: reduce)", css)
        self.assertIn("animation: none !important", css)
        self.assertIn("@media (max-width: 760px)", css)
        self.assertIn("@media (min-width: 761px)", css)
        # Idle groups + identity colour classes + visible state words (never colour-only).
        self.assertIn("floor-cluster-row", floor)
        self.assertIn("floor-state", floor)
        self.assertIn('.floor-orb[data-colour="ember"]', css)
        self.assertIn("floor-edge.is-flow", css)
        # Ask panel named speakers: server speaker labels + Ember copy, no raw "Studio Master" speaker name.
        ask = _all_js()["ask/panel.js"]
        self.assertIn("res.speakers", ask)
        self.assertIn("renderSpeaker", ask)
        self.assertIn("chat-speaker", ask)
        self.assertIn("Chat with Ember (Studio Master)", ask)
        self.assertNotIn("Chat with the Studio Master", ask)
        self.assertIn("chatSpeakerLabel", _read("core.js"))
        self.assertIn("chatSpeaker", _read("core.js"))

    def test_floor_task_waiting_shuttle_contract(self):
        floor = _all_js()["floor/panel.js"]
        model = _all_js()["floor/floor-model.js"]
        css = _all_css()["floor/panel.css"]
        # T-157: task/project helpers + detail sheet task box (no card-face text any more).
        for needle in ("taskLabel", "nodeContext", "cleanTaskStatus", "projectSourceNote", "taskSourceNote"):
            self.assertIn(needle, model)
        for needle in ("floor-task-id", "floor-sheet-task-box", "floor-sheet-task-status"):
            self.assertIn(needle, floor + "\n" + css)
        # T-158: waiting presentation state, child-driven edge flow, edgeDiff used by renderGraph.
        for needle in ("isWaiting", "waitingInfo", "waitingLabel", "presentationState", "edgeFlowActive", "edgeKey", "edgeDiff", "summaryPills"):
            self.assertIn(needle, model)
        self.assertIn("counts.waiting", model)
        self.assertIn('data-tone="waiting"', css)
        self.assertIn('data-state="waiting"', css)
        self.assertIn("edgeEls", floor)
        self.assertIn("M.edgeDiff(", floor)
        # T-159/T-162: bare icon lanes with the icon travelling on its task rail; no card chrome/text.
        for needle in ("cardModel", "cardAriaLabel", "shuttleModel", "pingpong", "shuttleFill", "stateCue", "floor-shuttle", "floor-orb-bob", "floor-lane"):
            self.assertIn(needle, model + "\n" + floor + "\n" + css)
        self.assertNotIn("floor-bob", model + "\n" + floor + "\n" + css)
        self.assertNotIn("floor-pod", floor + "\n" + css)
        self.assertNotIn("floor-card", floor + "\n" + css)
        build_src = floor.split("function buildNodeButton", 1)[1].split("function buildHubButton", 1)[0]
        self.assertNotIn("activityParts", build_src)
        self.assertNotIn("floor-activity", build_src)
        self.assertNotIn("floor-name", build_src)
        self.assertNotIn("floor-project", build_src)
        self.assertNotIn("floor-context", build_src)
        self.assertNotIn("const stale = Boolean(options.stale)", floor)
        self.assertIn("shuttleParts", build_src)
        self.assertIn("floor-shuttle", floor)
        self.assertIn("cardModel", build_src)
        self.assertIn("aria-label", build_src)
        # Word-driven icon positions and static reduced-motion fill via CSP-safe data attributes.
        for pos in range(0, 11):
            self.assertIn(f'.floor-shuttle[data-pos="{pos}"] .floor-shuttle-orb', css)
            self.assertIn(f'.floor-shuttle[data-fill="{pos}"] .floor-shuttle-fill', css)
        self.assertIn("floor-shuttle-sweep", css)
        self.assertIn("floor-orb-bob", css)
        self.assertIn('data-paused="true"', css)
        self.assertIn("animation-play-state: paused", css)
        reduced = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertIn(".floor-shuttle-orb { left: 0 !important; }", reduced)
        # T-162: calm message-only empty state, quota hint, focus restore by id, project-match wording.
        for needle in ("floorEmptyModel", "quotaLimitReached", "focusKeyFromDataset", "projectMatchNote", "floor-calm"):
            self.assertIn(needle, model + "\n" + floor + "\n" + css)
        for needle in ("No agents running at this time.", "The Studio is idle. Agents appear here when work is running.",
                       "Model quota or token limit reached — agents will reappear when usage resets.",
                       "View resting sessions"):
            self.assertIn(needle, model + "\n" + floor)
        self.assertIn('role: "status"', floor)
        # T-165: single calm announcement path (DOM role=status only, no duplicate ctx.announce),
        # cropped orb cascade fix, and toggle hidden in initial-error / connection-problem states.
        self.assertNotIn("ctx.announce(emptyModel.title", floor)
        self.assertIn(".floor-orb.floor-shuttle-orb {", css)
        orb_rule = css.split(".floor-orb.floor-shuttle-orb {", 1)[1].split("}", 1)[0]
        self.assertIn("width: 34px", orb_rule)
        self.assertIn("height: 34px", orb_rule)
        self.assertIn("position: absolute", orb_rule)
        init_err = floor.split("function renderInitialError", 1)[1].split("\n  // --- animations", 1)[0]
        self.assertIn('el.viewSeg.dataset.hidden = "true"', init_err)
        self.assertIn("hideToggle", floor)
        self.assertIn("effective.fetchError", floor.split("hideToggle", 1)[1].split(";", 1)[0])
        self.assertIn("lastFocusId", floor)
        self.assertIn("resolveFocusTarget", floor)
        self.assertNotIn("unmatched directory", floor + "\n" + model)
        # Detail sheet keeps the activity text + aria/title expose everything off the icon face.
        self.assertIn("activityParts(160)", floor)
        self.assertIn("card.ariaLabel", floor)
        self.assertIn("title: card.title", floor)

    def test_floor_roster_resting_contract(self):
        js = _all_js()
        floor = js["floor/panel.js"]
        model = js["floor/floor-model.js"]
        css = _all_css()["floor/panel.css"]
        styles = _read("styles.css")
        # T-173: roster reps (Chief etc.) always keep a quiet resting orb, never hidden in hubs.
        for needle in (
            "isRoster", "isRosterResting", "roster === true", 'ring: "hollow"', "resting: resting",
            "lastSeenMs", "lastSeenLabel", "relativeTime", "utcStamp", "structureSignature",
            '"#5fd4f4": "cyan"',
        ):
            self.assertIn(needle, model)
        self.assertIn('resting: "resting"', model)
        self.assertIn('resting: { ring: "hollow", pulse: false, badge: "" }', model)
        # Live node updated_ms is omitted from the structural signature (resting entries keep it).
        sig_src = model.split("function structureSignature", 1)[1].split("// --- deterministic graph layout", 1)[0]
        self.assertIn("entry.resting && n.timestamps ? n.timestamps.updated_ms : 0", sig_src)
        self.assertIn("M.structureSignature(", floor)
        self.assertNotIn("n.timestamps ? n.timestamps.updated_ms : 0, shuttle", floor)
        # Panel: resting nodes are graph nodes; calm + list render a quiet roster strip of orbs.
        for needle in (
            "buildRosterButton", "buildRosterStrip", "floor-roster", "floor-roster-btn",
            "floor-roster-title", "floor-roster-name", "Roster · resting", "roster · last seen",
            "restingSignature", "vm.resting", "entry.resting", "renderCalm(emptyModel, vm)",
            "renderRestingSheet(vm.groups, resting)",
        ):
            self.assertIn(needle, floor)
        roster_src = floor.split("function buildRosterButton", 1)[1].split("function buildRosterStrip", 1)[0]
        for needle in ("floor-orb floor-roster-orb", "card.cue.ring", "aria-label", "floor-roster-name"):
            self.assertIn(needle, roster_src)
        calm_src = floor.split("function renderCalm", 1)[1].split("// Polite live-region", 1)[0]
        self.assertIn("buildRosterStrip(vm)", calm_src)
        list_src = floor.split("function renderList", 1)[1].split("function updateRefActivity", 1)[0]
        self.assertIn("buildRosterStrip(vm)", list_src)
        self.assertIn("if (entry.resting) return;", list_src)
        # CSS: resting orb = hollow dim identity ring, no glow/pulse; distinct ring style (not colour-only).
        for needle in (
            ".floor-roster {", ".floor-roster-btn {", ".floor-roster-title {", ".floor-roster-name {",
            ".floor-roster-heading {", ".floor-calm-view {", ".floor-sheet-subhead {", ".floor-sheet-roster {",
            '.floor-orb[data-state="resting"] {', '.floor-orb[data-state="resting"] .floor-orb-pulse',
            '.floor-orb[data-state="resting"] .icon', '.floor-orb[data-ring="hollow"]',
            '.floor-state[data-state="resting"]', ".floor-graph-svg foreignObject .floor-roster-btn",
        ):
            self.assertIn(needle, css)
        resting_rule = css.split('.floor-orb[data-state="resting"] {', 1)[1].split("}", 1)[0]
        self.assertIn("box-shadow: none", resting_rule)
        self.assertIn("var(--floor-orb-ring", resting_rule)
        for colour in ("ember", "violet", "blue", "teal", "cyan", "rose", "amber", "sage", "stone"):
            self.assertIn(f"--floor-col-{colour}-ring:", styles)
            self.assertIn(f".floor-orb[data-colour=\"{colour}\"]", css)
        self.assertIn("--floor-col-cyan: #5fd4f4;", styles)
        self.assertIn("--floor-orb-ring:", styles)
        self.assertIn('.floor-orb[data-colour="teal"]', css)
        reduced_css = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertIn(".floor-roster-btn {", reduced_css)

    def test_floor_particle_overlay_contract(self):
        js = _all_js()
        floor = js["floor/panel.js"]
        particles = js["floor/floor-particles.js"]
        model = js["floor/floor-model.js"]
        css = _all_css()["floor/panel.css"]
        # Layout exposes additive quadratic bezier coordinates while keeping the SVG `d` path.
        self.assertIn("control: { x: cx, y: cy }", model)
        self.assertIn("start: { x: sx, y: sy }", model)
        # Pure particle module (no DOM) with the expected model helpers.
        self.assertNotIn("document.", particles)
        for needle in (
            "StudioFloorParticles", "bezierPointInto", "reconcileSystem", "advanceSystem",
            "staticDots", "MAX_PARTICLES", "flowProfile", "clampDt", "advanceT",
        ):
            self.assertIn(needle, particles)
        # Canvas overlay: imported module, DPR capped at 2, rAF with delta-time, paused/cleaned up,
        # reduced-motion static frame, canvas sized via attributes + CSS class (no inline styles).
        for needle in (
            "/plugins/floor/floor-particles.js", "FP.reconcileSystem", "FP.advanceSystem",
            "FP.bezierPointInto", "FP.staticDots", "requestAnimationFrame", "cancelAnimationFrame",
            "devicePixelRatio", "PARTICLE_MAX_DPR", '"floor-particles"', "teardownGraphParticles",
            "st.reducedMotion", "document.hidden", "ResizeObserver", "aria-hidden",
        ):
            self.assertIn(needle, floor)
        self.assertIn("Math.min(PARTICLE_MAX_DPR", floor)
        self.assertIn("canvas.getContext(\"2d\")", floor)
        particle_css = css.split(".floor-particles {", 1)[1].split("}", 1)[0]
        self.assertIn("position: absolute", particle_css)
        self.assertIn("pointer-events: none", particle_css)
        self.assertIn("width: 100%", particle_css)
        self.assertIn("height: 100%", particle_css)
        # Reduced motion keeps the static dots (same information, no motion/trail).
        self.assertIn("prefers-reduced-motion: reduce", css)

    def test_floor_tasks_rail_contract(self):
        js = _all_js()
        tasks = js["floor/floor-tasks.js"]
        floor = js["floor/panel.js"]
        model = js["floor/floor-model.js"]
        css = _all_css()["floor/panel.css"]
        # Pure helpers, UMD-ish attach, CSP-safe (no DOM/network in the helper module).
        self.assertNotIn("document.", tasks)
        self.assertNotIn("querySelector", tasks)
        self.assertNotIn("fetch(", tasks)
        for needle in (
            "StudioFloorTasks", "tasksRailModel", "taskItemLabel", "taskSheetModel",
            "findTaskItem", "taskFileHint", "compareIdsDesc", "taskCountsLine", "taskSummaryAria",
        ):
            self.assertIn(needle, tasks)
        # Honest states + labels come from the pure model.
        for needle in (
            "No running tasks", "No waiting tasks", "No backlog tasks",
            "Tasks unavailable — ", "Showing ", "GENERATED_ID_RE", "work/tasks/",
        ):
            self.assertIn(needle, tasks)
        # Snapshot carries tasks + tasks_rev; the incremental feed merge keeps them.
        self.assertIn("base.tasks = snapshot", model)
        self.assertIn("base.tasks_rev = snapshot", model)
        # Panel-side rail contract: snapshot-only tasks, toggle/aria, groups, sheet, announcements.
        self.assertIn("/plugins/floor/floor-tasks.js", floor)
        for needle in (
            "T.tasksRailModel", "floor-rail", "floor-rail-toggle", "floor-rail-body",
            "aria-expanded", "aria-controls", "Expand tasks", "Collapse tasks",
            "floor-task-item", "floor-task-group", "floor-task-chip", "floor-task-mark",
            "floor-task-title", "floor-task-owner", "floor-task-status",
            "railCollapsed", "isPhone()", "aria-haspopup", "renderTaskSheet",
            "floor-task-badge", "floor-task-sheet-id", "From work/ledger.md", "last known",
            "Tasks updated: ",
        ):
            self.assertIn(needle, floor)
        # Rail lives outside the SVG stage (and its particle canvas), in its own workspace column.
        self.assertIn("el.workspace.append(el.stageHost, el.rail)", floor)
        self.assertIn('root.querySelectorAll("[data-id]")', floor)
        self.assertIn("task|", floor)
        # CSS: desktop right column + collapsed tab, phone summary below, AA surfaces, touch targets.
        for needle in (
            ".floor-workspace {", "grid-template-columns: minmax(0, 1fr) 296px",
            '.floor-workspace[data-collapsed="true"]', ".floor-rail {", "position: sticky",
            ".floor-rail-toggle {", "min-height: var(--touch)",
            ".floor-task-item {", ".floor-task-title {", "-webkit-line-clamp: 2",
            '.floor-task-mark[data-group="running"]', '.floor-task-mark[data-group="waiting"]',
            ".floor-rail-foot", ".floor-task-badge",
        ):
            self.assertIn(needle, css)
        phone_css = css.split("@media (max-width: 760px)", 1)[1]
        self.assertIn(".floor-workspace { display: flex; flex-direction: column", phone_css)
        self.assertIn('.floor-rail[data-mode="phone"] .floor-rail-toggle-summary { display: inline; }', phone_css)
        reduced_css = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertIn(".floor-task-item,", reduced_css)
        self.assertIn(".floor-rail-toggle,", reduced_css)

    def test_usage_panel_contract_and_states(self):
        js = _all_js()
        panel = js["usage/panel.js"]
        model = js["usage/usage-model.js"]
        css = _all_css()["usage/panel.css"]
        styles = _read("styles.css")
        # Panel loads its own stylesheet + pure model, and only talks to the API through ui.api.
        self.assertIn('ensureStyle("/plugins/usage/panel.css")', panel)
        self.assertIn('import "/plugins/usage/usage-model.js"', panel)
        self.assertIn("ui.api.get", panel)
        self.assertNotIn("fetch(", panel)
        self.assertIn("export function createPanel", panel)
        self.assertIn("mount(", panel)
        # Window selector: four honest windows with aria-pressed state + per-window refetch.
        for needle in (
            '"/api/plugins/usage?window="', "&refresh=1", "usage-window-btn", "aria-pressed",
            "aria-label\": \"Usage time window", "selectWindow", "requestSeq", "cache.set", "win !== currentWindow",
            "U.WINDOW_OPTIONS",
        ):
            self.assertIn(needle, panel)
        # Header + KPI row + honesty of the totals basis.
        for needle in (
            "Usage & Optimizations", "Cost (USD)", "Tokens", "Sessions", "Steps", "Tool calls",
            "Active days", "usage-kpi--cost", "subagents", "toolCallsFailedLabel", "costSub",
        ):
            self.assertIn(needle, panel)
        # Tokens breakdown + cache efficiency: estimated tokens, never dollars.
        for needle in (
            "Cache efficiency", "usage-comp", "usage-token-rows", "usage-donut", "usage-donut-fill",
            "stroke-dasharray", "Estimated input saved", "estimated", "never a dollar figure",
            "1:1 cache-read token estimate", "Cache read share",
        ):
            self.assertIn(needle, panel)
        for needle in ("hit_ratio", "cache_read_share", "estimated_input_saved_tokens", "input_uncached", "donutArc"):
            self.assertIn(needle, model)
        # Series sparkline, breakdowns, top sessions, optimizations ledger.
        for needle in (
            "Steps per day", "usage-spark", "usage-spark-line", "role: \"img\"", "vector-effect",
            "Breakdowns", "By agent", "By project", "By task", "Show all ", "aria-expanded",
            "Top sessions", "usage-session-rank", "Optimizations", "Measured",
            "work/metrics/optimizations.json", "usage-opt-metrics", "usage-opt-delta", "usage-opt-receipt",
        ):
            self.assertIn(needle, panel)
        # Honest states: loading, degraded, unavailable, stale last-known, fetch error, empty.
        for needle in (
            "Loading usage", "Partial data", "Showing last known usage", "Usage unavailable",
            "Optimizations ledger unavailable", "Rollups unavailable", "Top sessions unavailable",
            "Partial rollups", "Partial sessions", "Could not refresh usage", "Couldn't load usage",
            "No usage recorded in this window yet", "Try again", "setAsOf", "ctx.announce",
        ):
            self.assertIn(needle, panel)
        for needle in (
            "no measured optimizations recorded yet", "No measured optimizations recorded yet",
            "not derivable from session records", "Totals summed from session records", "OpenCode cost field",
        ):
            self.assertIn(needle, model)
        # Model is pure (no DOM, no network) and exposes the tested helpers.
        for banned in ("document.", "querySelector", "fetch(", "XMLHttpRequest", "innerHTML"):
            self.assertNotIn(banned, model)
        for needle in (
            "describePayload", "fmtTokens", "fmtCost", "fmtPct", "rangeLabel", "seriesGeometry",
            "seriesAria", "optimizationDelta", "optValue", "optimizationsModel", "sourceIssues",
            "tokenSegments", "tokenRows", "identityColour", "sessionRows", "taskRows",
        ):
            self.assertIn(needle, model)
        # CSS: Studio presence language, touch targets, phone/desktop layouts, reduced motion.
        for needle in (
            ".usage-panel {", ".usage-window-btn", "min-height: var(--touch)", ".usage-status-chip",
            ".usage-kpis {", ".usage-kpi--cost", ".usage-overview", ".usage-comp-seg[data-seg=\"cache\"]",
            ".usage-donut-fill", ".usage-cache-row--saved", ".usage-spark-line",
            ".usage-breakdown-grid", ".usage-id[data-colour=\"blue\"]", ".usage-row-bar",
            ".usage-sessions {", ".usage-opts {", ".usage-opt-delta", ".usage-unavailable {",
            ".usage-chip--estimated", "tabular-nums", "column-count: 2",
            "@media (max-width: 900px)", "@media (max-width: 560px)", "@media (min-width: 1000px)",
        ):
            self.assertIn(needle, css)
        self.assertIn("@media (prefers-reduced-motion: reduce)", css)
        reduced = css.split("@media (prefers-reduced-motion: reduce)", 1)[1]
        self.assertIn("animation: none", reduced)
        phone = css.split("@media (max-width: 560px)", 1)[1]
        self.assertIn(".usage-window { width: 100%; }", phone)
        self.assertIn(".usage-kpi--cost,", phone)
        # Tokens live in /styles.css (defined before use) — no magic colours in the panel sheet.
        for token in (
            "--usage-id-blue:", "--usage-id-ember:", "--usage-id-stone:", "--usage-tok-cache:",
            "--usage-tok-input:", "--usage-tok-write:", "--usage-tok-output:", "--usage-tok-reasoning:",
            "--usage-bar-track:", "--usage-series-area:", "--usage-card-bg:", "--usage-cost-glow:",
            "--usage-donut-track:",
        ):
            self.assertIn(token, styles)


class DripPanelTests(unittest.TestCase):
    def _drip(self):
        manifest = json.loads((PLUGINS / "drip" / "plugin.json").read_text(encoding="utf-8"))
        panel = _all_js()["drip/panel.js"]
        model = _all_js()["drip/drip-model.js"]
        css = _all_css()["drip/drip.css"]
        styles = _read("styles.css")
        return manifest, panel, model, css, styles

    def test_drip_manifest_and_contract(self):
        manifest, panel, model, css, styles = self._drip()
        self.assertEqual(manifest["id"], "drip")
        self.assertEqual(manifest["name"], "The Drip")
        self.assertEqual(manifest["nav"], {"label": "Drip", "order": 26, "icon": "pulse"})
        self.assertEqual(manifest["panes"], [{"id": "drip", "title": "The Drip", "kind": "floor", "order": 26}])
        self.assertEqual(manifest["capabilities"], ["read"])
        self.assertFalse(manifest["core"])
        self.assertEqual(manifest["version"], "1.0.0")
        self.assertLessEqual(len(manifest["description"]), 300)
        # Panel imports stylesheet + pure model, uses the shared api client, reads existing read-only routes.
        self.assertIn('ensureStyle("/plugins/drip/drip.css")', panel)
        self.assertIn('import "/plugins/drip/drip-model.js"', panel)
        self.assertIn("ui.api.get", panel)
        self.assertNotIn("fetch(", panel)
        self.assertNotIn("XMLHttpRequest", panel)
        for needle in ("/api/plugins/floor", "/api/plugins/floor/feed?since=", "/api/plugins/status/status", "reset", "since_applied", "/api/plugins/floor"):
            self.assertIn(needle, panel)
        self.assertIn("export function createPanel", panel)
        for hook in ("mount(", "onShow()", "onHide()", "onRefresh()", "unmount()"):
            self.assertIn(hook, panel)
        # Pure model is DOM/timer/network free and UMD (module.exports + IVDrip global) with no randomness.
        for banned in ("document.", "querySelector", "fetch(", "XMLHttpRequest", "innerHTML", "Math.random", "setTimeout", "setInterval"):
            self.assertNotIn(banned, model)
        self.assertIn("root.IVDrip = API", model)
        self.assertIn("module.exports = API", model)
        self.assertIn("payloadToScene", model)
        self.assertIn("staticFrame", model)
        self.assertIn("sentenceFor", model)
        self.assertNotIn("createRequire", panel + model)

    def test_drip_tokens_caps_and_css_budget(self):
        manifest, panel, model, css, styles = self._drip()
        root = styles.split(":root {", 1)[1].split("}", 1)[0]
        tokens = {m.group(1): m.group(2).strip() for m in re.finditer(r"(--[a-z0-9-]+):\s*([^;]+);", root)}
        expected = {
            "--iv-blood-900": "#3a0710", "--iv-blood-700": "#7c1422", "--iv-blood-500": "#c22436",
            "--iv-blood-300": "#ff7a6e", "--iv-blood-100": "#ffd9cf",
            "--iv-bag-deep": "#5c0d18", "--iv-bag-mid": "#8e1424", "--iv-bag-top": "#b3242f",
            "--iv-bag-sheen": "#ff8a6a", "--iv-paper": "#efe6d4", "--iv-paper-ink": "#1f1c16",
            "--iv-luer": "#e2c9b6", "--iv-luer-ring": "#f2a93b",
            "--iv-film": "rgba(243, 236, 223, 0.10)", "--iv-film-line": "rgba(255, 236, 226, 0.5)",
            "--iv-chrome": "#c9beac", "--iv-amber-glow": "rgba(242, 169, 59, 0.35)",
        }
        for token, value in expected.items():
            with self.subTest(token=token):
                self.assertEqual(tokens.get(token), value)
        # Scene palette reuses existing tokens instead of adding new floor/usage duplicates.
        for reused in ("--floor-field", "--floor-field-2", "--floor-orb-ring", "--floor-halo", "--floor-edge", "--floor-edge-active", "--floor-node-line", "--floor-col-ember", "--floor-col-cyan", "--amber-bright", "--ember-bright"):
            self.assertIn(reused, css)
        self.assertNotIn("--drip-", css)
        # Budgets (spec section 6.1): inline SVG node cap / filter / gradient / pool caps, CSS <= 14 KiB.
        self.assertLessEqual(len(css.encode("utf-8")), 14 * 1024)
        for needle in (
            "nodes:220", "filters:2", "gradients:10", "clipPaths:4", "patterns:1", "bubbles:22",
            "orbActive:8", "orbRest:4", "orbs:12", "edges:7", "ambientEdges:14",
            "minIntervalMs:800", "idleIntervalMs:6000", "rateTauMs:8000", "rateWindowMs:60000",
            "ratePublishMs:30000", "rateMaxSamples:64",
        ):
            self.assertIn(needle.replace(" ", ""), model.replace(" ", ""))
        flat_model = model.replace(" ", "")
        for needle in ("bag:8", "chamber:4", "tube:5", "pulses:5", "CLAMP_U=0.60"):
            self.assertIn(needle, flat_model)
        # Graphic-only crimson contrast (>= 3.0 for UI graphics, AA 3:1).
        self.assertGreaterEqual(contrast_ratio("#c22436", "#080a0b"), 3.0)
        self.assertLess(contrast_ratio("#b87a22", "#efe6d4"), 4.5, "amber-deep on bag paper stays forbidden")

    def test_drip_csp_safe_scene_a11y_and_reduced_motion(self):
        manifest, panel, model, css, styles = self._drip()
        # Scene builder is DOM-node safe (ui.svgEl only), decorative + one polite live region (no duplicate announcements).
        for needle in (
            "ui.svgEl", 'aria-hidden": "true"', 'focusable: "false"', 'role: "status"', 'aria-live": "polite"',
            "prefers-reduced-motion: reduce", "matchMedia", "document.hidden", "requestAnimationFrame",
            "cancelAnimationFrame", "visibilitychange", "IntersectionObserver", "disconnect()",
            "removeEventListener", "performance.now", "clip-path", "feGaussianBlur",
        ):
            self.assertIn(needle, panel)
        self.assertEqual(panel.count('role: "status"'), 1, "single live region")
        self.assertNotIn("ctx.announce(", panel)
        # No per-frame DOM geometry reads in the loop.
        for banned in ("getBoundingClientRect", "getTotalLength", "getPointAtLength", "offsetWidth", "scrollLeft"):
            self.assertNotIn(banned, panel)
        # Scene visual state helpers + reduced-motion static frames + state table.
        for needle in (
            "data-state", "data-clamp", "data-dim", "data-burst", "staticFrame", "drawStaticNow",
            "sceneState", "payloadToScene", "prefers-reduced-motion",
        ):
            self.assertIn(needle, panel + "\n" + model)
        for glyph in ("●", "◌", "◆", "✕", "○", "✓", "!"):
            self.assertIn(glyph, model)
        # CSS gates every loop with no-preference and turns everything off under reduce.
        self.assertIn("@media (prefers-reduced-motion:no-preference)", css)
        self.assertIn("@media (prefers-reduced-motion:reduce)", css)
        reduced = css.split("@media (prefers-reduced-motion:reduce)", 1)[1]
        self.assertIn("animation:none !important", reduced)
        self.assertIn("transition:none !important", reduced)
        # Touch targets >= 44 px (buttons) and phone layout rules.
        self.assertIn("min-height:var(--touch)", css)
        self.assertIn("min-width:var(--touch)", css)
        self.assertIn("@media (max-width:760px)", css)
        self.assertIn("@media (max-width:900px)", css)
        self.assertIn("dp-scene", panel)
        self.assertIn(".dp-scene{", css)
        # One-way flow: the model only adds u and the renderer never reverses it.
        self.assertIn("advanceFlow", model)
        self.assertIn("Math.min(1, b.u + du)", model)

    def test_drip_iv_naming_only_in_visible_copy(self):
        manifest, panel, model, css, styles = self._drip()
        # IV vocabulary required in the panel copy.
        for needle in (
            "IV · live", "The Drip", "RATE", "BAG", "ev/min", "not measured", "Cells", "Resting cells",
            "Tasks", "Check now", "No agents running at this time.",
            "Model quota or token limit reached — agents will reappear when usage resets.",
            "Connecting to the drip…", "Live infusion — drip rate, bag level, cells and their real states from the read-only feed.",
        ):
            self.assertIn(needle, panel)
        # No retired product names in user-visible copy; API path literals are code only.
        stripped = re.sub(r"/api/plugins/floor[^\s\"']*", "", panel)
        self.assertNotRegex(stripped.lower(), r"\bfloor\b")
        self.assertNotRegex(panel + "\n" + model, r"\bStudio\b")
        self.assertNotIn('"The Floor"', panel + model)
        self.assertNotIn("Studio Master", panel + model)

    def test_favicon_is_local_svg(self):
        favicon = _read("favicon.svg")
        self.assertIn("<svg", favicon)
        self.assertNotIn("http/", favicon.replace("http://www.w3.org/2000/svg", ""))


class CoreJsTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "node not installed")
    def test_core_helpers_via_node_test(self):
        test_files = [
            ROOT / "tests" / "js" / "core.test.mjs",
            ROOT / "tests" / "js" / "floor.test.mjs",
            ROOT / "tests" / "js" / "floor-tasks.test.mjs",
            ROOT / "tests" / "js" / "usage.test.mjs",
            ROOT / "tests" / "js" / "drip.test.mjs",
        ]
        for test_file in test_files:
            self.assertTrue(test_file.is_file())
            proc = subprocess.run(
                ["node", "--test", str(test_file)],
                cwd=str(ROOT),
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
            if proc.returncode != 0:
                self.fail(f"node --test {test_file.name} failed:\n{proc.stdout}\n{proc.stderr}")
            self.assertIn("pass", proc.stdout + proc.stderr)


if __name__ == "__main__":
    unittest.main()
