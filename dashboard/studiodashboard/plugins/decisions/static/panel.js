/* Your move (decisions) plugin panel — Waiting-on-owner cards wired to /api/plugins/decisions + recent decisions history. */
import * as ui from "/ui.js";
import { ensureStyle } from "/ui.js";
import { createYourMove } from "/yourmove.js";

export function createPanel(ctx) {
  let root = null;
  let controller = null;

  return {
    async mount(container) {
      ensureStyle("/plugins/decisions/panel.css");
      root = ui.h("div", { class: "view decisions-panel" });
      const head = ui.panelHead({
        kicker: "Owner decisions",
        title: "Your move",
        lead: "Approve, deny, reply or snooze Waiting-on-owner items. Decisions are appended to the Studio work folder and wake the Studio Master; cards start collapsed.",
        id: "decisions-title",
      });
      root.appendChild(head);
      const host = ui.h("div");
      root.appendChild(host);
      container.appendChild(root);
      controller = createYourMove(ctx, { recent: true });
      await controller.start(host);
    },
    onShow() {
      if (controller) controller.onShow();
    },
    onHide() {
      if (controller) controller.onHide();
    },
    async onRefresh() {
      if (controller) await controller.refresh();
    },
    async refresh() {
      if (controller) await controller.refresh();
    },
    unmount() {
      if (controller) controller.destroy();
    },
  };
}
