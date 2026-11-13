/**
 * Promise-based modal dialogs — replaces alert/confirm/prompt.
 *
 * Modal.alert(...)   → Promise<void>
 * Modal.confirm(...) → Promise<boolean>
 * Modal.form(...)    → Promise<object|null>
 * Modal.custom(...)  → manual control (returns a handle with .close())
 */
const Modal = (() => {
  /**
   * Derive the scroll lock from what is actually on the page. A counter drifts
   * if a close is ever missed, and the drift leaves the page permanently
   * unscrollable with no way back short of a reload.
   */
  function syncScrollLock() {
    const anyOpen = document.querySelector(".modal-overlay") !== null;
    document.body.style.overflow = anyOpen ? "hidden" : "";
  }

  function esc(text) {
    return String(text ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));
  }

  /**
   * Build and show a modal. `opts.buttons[].value` is what the promise resolves
   * to; a button may instead provide `onClick(body)` returning the value, and
   * returning `Modal.KEEP_OPEN` leaves the dialog up.
   */
  function show(opts) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";

      const modal = document.createElement("div");
      // `wide` is true (620px) or "xl" (820px, for editors and tables).
      modal.className =
        "modal" + (opts.wide === "xl" ? " modal-xl" : opts.wide ? " modal-wide" : "");
      overlay.appendChild(modal);

      const cancelValue = "cancelValue" in opts ? opts.cancelValue : null;

      if (opts.title) {
        const header = document.createElement("div");
        header.className = "modal-header";
        header.innerHTML =
          `<h3>${esc(opts.title)}</h3>` +
          (opts.subtitle ? `<p>${esc(opts.subtitle)}</p>` : "");

        const closeButton = document.createElement("button");
        closeButton.type = "button";
        closeButton.className = "modal-close";
        closeButton.setAttribute("aria-label", "Close dialog");
        closeButton.title = "Close";
        closeButton.textContent = "×";
        closeButton.addEventListener("click", () => close(cancelValue));
        header.appendChild(closeButton);
        modal.appendChild(header);
      }

      const body = document.createElement("div");
      body.className = "modal-body";
      if (typeof opts.body === "string") body.innerHTML = opts.body;
      else if (opts.body instanceof Node) body.appendChild(opts.body);
      modal.appendChild(body);

      const footer = document.createElement("div");
      footer.className = "modal-footer";
      modal.appendChild(footer);

      let closed = false;
      function close(value) {
        if (closed) return;
        closed = true;
        overlay.remove();
        syncScrollLock();
        resolve(value);
      }

      const buttons = opts.buttons || [{ label: "OK", variant: "primary", value: true }];
      buttons.forEach((spec) => {
        const btn = document.createElement("button");
        btn.className = `btn btn-${spec.variant || "ghost"}`;
        btn.textContent = spec.label;
        btn.addEventListener("click", async () => {
          if (!spec.onClick) return close(spec.value);
          btn.disabled = true;
          try {
            const result = await spec.onClick(body, { close, setBusy: (b) => (btn.disabled = b) });
            if (result === Modal.KEEP_OPEN) btn.disabled = false;
            else close(result);
          } catch (error) {
            btn.disabled = false;
            Modal.alert("Something went wrong", error.message || String(error));
          }
        });
        footer.appendChild(btn);
        spec.element = btn;
      });

      // A modal only closes through an explicit control: the X or one of its
      // footer buttons. This prevents a stray click on the backdrop (or Escape)
      // from discarding an in-progress form.

      document.body.appendChild(overlay);
      syncScrollLock();

      if (opts.onMount) opts.onMount(body, { close });

      const focusTarget =
        body.querySelector("input:not([type=checkbox]), select, textarea") ||
        footer.querySelector(".btn-primary");
      if (focusTarget) setTimeout(() => focusTarget.focus(), 40);
    });
  }

  /** Render one form field spec into the modal body. */
  function renderField(field) {
    const wrap = document.createElement("div");
    wrap.className = "field";
    // Lets an onChange handler find a sibling field by name to show or hide it.
    if (field.name) wrap.dataset.field = field.name;
    if (field.hidden) wrap.style.display = "none";

    if (field.type === "info") {
      wrap.innerHTML = field.html || `<p>${esc(field.text)}</p>`;
      return { wrap, read: () => undefined };
    }

    if (field.label) {
      const label = document.createElement("label");
      label.textContent = field.label;
      wrap.appendChild(label);
    }

    let read;
    /**
     * Set by field types that own their DOM, so another field can redraw them.
     * The combo form uses it to keep its ordered list in step with the
     * checklist beside it.
     */
    let refresh;

    if (field.type === "select") {
      const select = document.createElement("select");
      (field.options || []).forEach((opt) => {
        const option = document.createElement("option");
        option.value = opt.value;
        option.textContent = opt.label;
        if (opt.disabled) option.disabled = true;
        if (String(opt.value) === String(field.value)) option.selected = true;
        select.appendChild(option);
      });
      if (field.onChange) {
        select.addEventListener("change", () => field.onChange(select.value, select));
      }
      wrap.appendChild(select);
      read = () => select.value;
    } else if (field.type === "checklist") {
      /**
       * An array, not a Set, so the picked order survives.
       *
       * A Set made the selection unordered, which was fine while nothing read
       * the order — but a combo's model list *is* its priority order: the first
       * member is the one tried first. Keeping the picks in an array lets
       * `read()` report them the way they were ticked, which is what a
       * newly-added member wants (last), and what the ordered list below the
       * checklist renders from.
       */
      let selected = [...(field.value || [])];
      const groups = field.groups || [{ items: field.options || [] }];
      const flat = groups.flatMap((g) => g.items);

      if (field.searchable && flat.length > 8) {
        const search = document.createElement("input");
        search.type = "text";
        search.placeholder = "Filter…";
        search.className = "checklist-search";
        wrap.appendChild(search);
        search.addEventListener("input", () => {
          const term = search.value.toLowerCase();
          list.querySelectorAll(".checklist-item").forEach((row) => {
            row.style.display = row.dataset.search.includes(term) ? "" : "none";
          });
          list.querySelectorAll(".checklist-group").forEach((head) => {
            const rows = [...head.parentElement.children];
            const idx = rows.indexOf(head);
            let anyVisible = false;
            for (let i = idx + 1; i < rows.length; i++) {
              if (rows[i].classList.contains("checklist-group")) break;
              if (rows[i].style.display !== "none") anyVisible = true;
            }
            head.style.display = anyVisible ? "" : "none";
          });
        });
      }

      /**
       * The caller's hook for a control that belongs to one row rather than the
       * form — the combo picker's per-model test button. It is handed the value
       * and returns whichever button to append; the row layout puts it on the
       * right, so it does not depend on the row's own click behaviour.
       */
      const rowAction = field.itemAction;
      /** Last verdict per row, so the checklist restores it on a redraw too. */
      const checklistRefreshers = new Map();

      const list = document.createElement("div");
      list.className = "checklist";

      if (flat.length === 0) {
        list.innerHTML = `<div class="checklist-empty">${esc(field.emptyText || "Nothing to choose from yet.")}</div>`;
      }

      groups.forEach((group) => {
        if (group.label && group.items.length) {
          const head = document.createElement("div");
          head.className = "checklist-group";
          head.textContent = group.label;
          list.appendChild(head);
        }
        group.items.forEach((item) => {
          const row = document.createElement("label");
          row.className = "checklist-item";
          row.dataset.search = `${item.label} ${item.value}`.toLowerCase();

          const box = document.createElement("input");
          box.type = field.single ? "radio" : "checkbox";
          if (field.single) box.name = `radio-${field.name}`;
          box.value = item.value;
          box.checked = selected.includes(item.value);
          box.addEventListener("change", () => {
            if (field.single) {
              selected = box.checked ? [item.value] : [];
            } else if (box.checked) {
              // Pushed to the end: a member added just now has no place among
              // the existing priorities, and "last" is the neutral choice.
              if (!selected.includes(item.value)) selected.push(item.value);
            } else {
              selected = selected.filter((value) => value !== item.value);
            }
            if (field.onChange) field.onChange([...selected]);
          });

          const text = document.createElement("span");
          text.className = "mono";
          text.textContent = item.label;

          row.append(box, text);
          const action = rowAction ? rowAction(item.value, row) : null;
          if (action) {
            row.appendChild(action);
            if (typeof action.refreshState === "function") {
              checklistRefreshers.set(item.value, action.refreshState);
            }
          }
          list.appendChild(row);
        });
      });

      wrap.appendChild(list);
      read = () => [...selected];
      refresh = () => checklistRefreshers.forEach((refreshState) => refreshState());
    } else if (field.type === "order") {
      /**
       * An ordered list of what has already been picked.
       *
       * The checklist next to it is fine for *choosing* models but useless for
       * ordering them: its rows sit in provider order and only re-arrange when
       * something is ticked or unticked, so the one thing a combo needs — which
       * model is tried first — cannot be expressed there at all.
       *
       * Rows carry an index, the same mono label the checklist shows, and three
       * buttons. Buttons rather than drag-and-drop: HTML5 drag does not work on
       * touch, and a modal that cannot be reordered on a phone is worse than one
       * that needs a few taps. `setOrder` swaps neighbours rather than splicing,
       * so the two moved rows keep their DOM nodes and the list does not jump.
       */
      let order = [...(field.value || [])];
      const labels = field.labels || new Map();
      /** Refresh handles from per-row buttons, so a redraw can restore them. */
      const rowRefreshers = new Map();

      const list = document.createElement("div");
      list.className = "order-list";
      wrap.appendChild(list);

      const setOrder = (next) => {
        order = next;
        paint();
        if (field.onChange) field.onChange([...order]);
      };

      function paint() {
        list.innerHTML = "";
        if (order.length === 0) {
          list.innerHTML = `<div class="order-empty">${esc(
            field.emptyText || "Nothing selected yet."
          )}</div>`;
          return;
        }

        order.forEach((value, index) => {
          const row = document.createElement("div");
          row.className = "order-row";

          const rank = document.createElement("span");
          rank.className = "order-index";
          rank.textContent = String(index + 1);

          const text = document.createElement("span");
          text.className = "mono";
          // A member saved before its provider was renamed has no label in the
          // current catalogue; showing the raw address beats showing nothing.
          text.textContent = labels.get(value) || value;

          const actions = document.createElement("div");
          actions.className = "order-actions";

          const move = (delta, glyph, title) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "order-btn";
            btn.textContent = glyph;
            btn.title = title;
            btn.setAttribute("aria-label", title);
            btn.disabled = delta < 0 ? index === 0 : index === order.length - 1;
            btn.addEventListener("click", () => {
              const swap = [...order];
              [swap[index], swap[index + delta]] = [swap[index + delta], swap[index]];
              setOrder(swap);
            });
            return btn;
          };

          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "order-btn order-remove";
          remove.textContent = "✕";
          remove.title = "Remove from the combo";
          remove.setAttribute("aria-label", "Remove from the combo");
          remove.addEventListener("click", () =>
            setOrder(order.filter((v) => v !== value))
          );

          const extra = field.itemAction ? field.itemAction(value, row) : null;
          // The row is rebuilt on every paint, so a verdict the button showed
          // has to be re-applied to the new element or a reorder would forget
          // it. `paint` below runs once per refresh, so the new element picks
          // the state up on the way out.
          if (extra && typeof extra.refreshState === "function") {
            rowRefreshers.set(value, extra.refreshState);
          }

          actions.append(
            move(-1, "▲", "Move up"),
            move(1, "▼", "Move down"),
            remove
          );
          if (extra) actions.prepend(extra);
          row.append(rank, text, actions);
          list.appendChild(row);
        });
        // Every row now holds its own new element; hand each its last verdict.
        rowRefreshers.forEach((refreshState) => refreshState());
      }

      paint();
      read = () => [...order];
      /**
       * Redraw from a list the caller owns.
       *
       * The field cannot follow the data by itself: the authoritative array
       * lives in the form that uses it (a combo's priority order is written by
       * the checklist too), so repainting the field's own copy showed a list
       * that was stale the moment a box was ticked. Passing the new list in
       * keeps the field a pure view of whatever the caller holds.
       */
      refresh = (next) => {
        if (Array.isArray(next)) order = [...next];
        rowRefreshers.clear();
        paint();
      };
    } else if (field.type === "textarea") {
      const area = document.createElement("textarea");
      area.rows = field.rows || 4;
      area.placeholder = field.placeholder || "";
      area.value = field.value || "";
      wrap.appendChild(area);
      read = () => area.value.trim();
    } else if (field.type === "custom") {
      /**
       * A control the caller builds itself.
       *
       * `field.mount(wrap)` returns `{ read, focus }`; `read()` supplies the
       * value the form collects. This keeps a widget too large to fit the field
       * vocabulary — the rich email editor, say — out of this file while it
       * still behaves like every other field to `validate` and `onSubmit`.
       */
      const api = field.mount(wrap) || {};
      read = () => (api.read ? api.read() : undefined);
      if (api.focus) wrap.focusControl = api.focus;
    } else {
      const input = document.createElement("input");
      input.type =
        field.type === "password" ? "password"
        : field.type === "number" ? "number"
        : field.type === "date" ? "date"
        : "text";
      input.placeholder = field.placeholder || "";
      if (field.value !== undefined && field.value !== null) input.value = field.value;
      if (field.min !== undefined) input.min = field.min;
      if (field.max !== undefined) input.max = field.max;
      if (field.step !== undefined) input.step = field.step;
      wrap.appendChild(input);
      /**
       * A per-field hook, for wiring one control to another — a text input that
       * suggests a value for a sibling field, say. The form-level `onMount` runs
       * once for the whole body and knows the fields by name; this runs for the
       * one control that needs to listen to itself.
       */
      if (field.onMount) field.onMount(input, wrap);
      read = () =>
        field.type === "number"
          ? (input.value === "" ? undefined : Number(input.value))
          : input.value.trim();
    }

    if (field.hint) {
      const hint = document.createElement("div");
      hint.className = "field-hint";
      hint.innerHTML = field.hint;
      wrap.appendChild(hint);
    }

    return { wrap, read, refresh };
  }

  return {
    KEEP_OPEN: Symbol("keep-open"),

    alert(title, message, opts = {}) {
      return show({
        title,
        body: message ? `<p>${esc(message)}</p>` : opts.html || "",
        wide: opts.wide,
        buttons: [{ label: opts.okLabel || "OK", variant: "primary", value: true }],
      });
    },

    /** Like alert but the body is trusted HTML the caller built. */
    info(title, html, opts = {}) {
      return show({
        title,
        subtitle: opts.subtitle,
        body: html,
        wide: opts.wide,
        buttons: [{ label: opts.okLabel || "Close", variant: "primary", value: true }],
      });
    },

    confirm(title, message, opts = {}) {
      return show({
        title,
        body: `<p>${esc(message)}</p>`,
        cancelValue: false,
        buttons: [
          { label: opts.cancelLabel || "Cancel", variant: "ghost", value: false },
          {
            label: opts.confirmLabel || "Confirm",
            variant: opts.danger ? "danger" : "primary",
            value: true,
          },
        ],
      });
    },

    /**
     * Render a set of fields and resolve to `{name: value}`, or null on cancel.
     * `opts.validate(values)` may return an error string to keep the modal open.
     */
    form(title, fields, opts = {}) {
      const container = document.createElement("div");
      const readers = {};
      const rendered = {};

      fields.forEach((field) => {
        const { wrap, read, refresh } = renderField(field);
        container.appendChild(wrap);
        if (field.name) {
          readers[field.name] = read;
          /**
           * The element, plus a `refresh` handle for fields that own their DOM.
           * Attached to the element rather than kept in a second map so
           * `opts.onMount` can reach a sibling field with a plain lookup:
           * `fields.modelsOrdered.refresh()`.
           */
          if (refresh) wrap.refresh = refresh;
          rendered[field.name] = wrap;
        }
      });

      return show({
        title,
        subtitle: opts.subtitle,
        body: container,
        wide: opts.wide,
        cancelValue: null,
        buttons: [
          { label: opts.cancelLabel || "Cancel", variant: "ghost", value: null },
          {
            label: opts.submitLabel || "Save",
            variant: "primary",
            async onClick() {
              const values = {};
              for (const [name, read] of Object.entries(readers)) values[name] = read();

              if (opts.validate) {
                const error = opts.validate(values);
                if (error) {
                  Toast.show(error, "err");
                  return Modal.KEEP_OPEN;
                }
              }

              if (opts.onSubmit) {
                const result = await opts.onSubmit(values);
                if (result === false) return Modal.KEEP_OPEN;
              }

              return values;
            },
          },
        ],
        onMount: opts.onMount ? (body, api) => opts.onMount(body, { ...api, fields: rendered }) : undefined,
      });
    },

    /** Full control: caller supplies buttons and gets the body element. */
    custom: show,
    escape: esc,
  };
})();

/** Small non-blocking notifications for successes and background failures. */
const Toast = {
  /**
   * Show a toast and return a handle whose `remove()` takes it down early.
   *
   * Callers that raise a "in progress…" toast and then report the real outcome
   * need to clear it themselves rather than wait out the timeout — otherwise the
   * two messages sit on screen together. Returns a no-op handle when there is no
   * toast host (a bare page), so `.remove()` never throws.
   */
  show(message, kind = "info", ms = 4000) {
    const host = document.getElementById("toasts");
    if (!host) return { remove() {} };

    const toast = document.createElement("div");
    toast.className = `toast ${kind}`;
    toast.textContent = message;
    host.appendChild(toast);

    const timer = setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateX(16px)";
      toast.style.transition = "opacity 0.18s, transform 0.18s";
      setTimeout(() => toast.remove(), 200);
    }, ms);

    return {
      remove() {
        clearTimeout(timer);
        toast.remove();
      },
    };
  },
  ok(message) { Toast.show(message, "ok"); },
  err(message) { Toast.show(message, "err", 6000); },
  warn(message) { Toast.show(message, "warn", 5000); },
};
