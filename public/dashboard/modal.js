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
      modal.className = "modal" + (opts.wide ? " modal-wide" : "");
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
      const selected = new Set(field.value || []);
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
          box.checked = selected.has(item.value);
          box.addEventListener("change", () => {
            if (field.single) {
              selected.clear();
              if (box.checked) selected.add(item.value);
            } else if (box.checked) selected.add(item.value);
            else selected.delete(item.value);
            if (field.onChange) field.onChange([...selected]);
          });

          const text = document.createElement("span");
          text.className = "mono";
          text.textContent = item.label;

          row.append(box, text);
          list.appendChild(row);
        });
      });

      wrap.appendChild(list);
      read = () => [...selected];
    } else if (field.type === "textarea") {
      const area = document.createElement("textarea");
      area.rows = field.rows || 4;
      area.placeholder = field.placeholder || "";
      area.value = field.value || "";
      wrap.appendChild(area);
      read = () => area.value.trim();
    } else {
      const input = document.createElement("input");
      input.type = field.type === "password" ? "password" : field.type === "number" ? "number" : "text";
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

    return { wrap, read };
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
        const { wrap, read } = renderField(field);
        container.appendChild(wrap);
        if (field.name) {
          readers[field.name] = read;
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
  show(message, kind = "info", ms = 4000) {
    const host = document.getElementById("toasts");
    if (!host) return;

    const toast = document.createElement("div");
    toast.className = `toast ${kind}`;
    toast.textContent = message;
    host.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateX(16px)";
      toast.style.transition = "opacity 0.18s, transform 0.18s";
      setTimeout(() => toast.remove(), 200);
    }, ms);
  },
  ok(message) { Toast.show(message, "ok"); },
  err(message) { Toast.show(message, "err", 6000); },
  warn(message) { Toast.show(message, "warn", 5000); },
};
