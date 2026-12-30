// Interactive composer: renders the scope buttons, the stage board and the
// generated start command into <div id="aidlc-composer"> on
// docs/guide/05-1-interactive-composer.md, in three numbered steps.
// All rules live in composer-logic.js; this file only draws and listens.
// Loaded on every page (zensical.toml extra_javascript) and does nothing on a
// page without the mount point.

import {
  buildCommand,
  defaultReview,
  defaultTestStrategy,
  effectiveReview,
  effectiveTestStrategy,
  findScope,
  fromHash,
  lostInputs,
  planChanges,
  planSummary,
  scopeDefaults,
  scopeShown,
  toHash,
  togglePhase,
} from "./composer-logic.js";

const DATA_URL = new URL("composer-data.json", import.meta.url);

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "text") node.textContent = value;
    else if (name === "class") node.className = value;
    else node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

function capitalize(word) {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function select(id, options, value, onChange) {
  const node = el("select", { id });
  for (const option of options) {
    node.append(el("option", { value: option.value, text: option.label, selected: option.value === value }));
  }
  node.addEventListener("change", () => onChange(node.value));
  return node;
}

function field(label, control, hint) {
  return el("div", { class: "aidlc-composer__field" }, [
    el("label", { for: control.id, text: label }),
    control,
    hint ? el("span", { class: "aidlc-composer__hint", text: hint }) : null,
  ]);
}

function step(number, title, hint) {
  return el("div", { class: "aidlc-composer__step" }, [
    el("span", { class: "aidlc-composer__num", "aria-hidden": "true", text: String(number) }),
    el("span", { class: "aidlc-composer__step-title", text: title }),
    hint ? el("span", { class: "aidlc-composer__hint", text: hint }) : null,
  ]);
}

function mount(root, data) {
  const fallback = data.scopes.some((s) => s.name === "feature") ? "feature" : data.scopes[0].name;
  let state = fromHash(data, location.hash, fallback);
  // A shared link that changes a setting opens the advanced options, so the reader sees it.
  const changesSettings = () => [...new URLSearchParams(toHash(data, state).slice(1)).keys()]
    .some((key) => !["scope", "skip", "add"].includes(key));
  let advancedOpen = changesSettings();
  const stageName = new Map(data.stages.map((stage) => [stage.slug, `${stage.number} ${stage.name}`]));

  const scopesBox = el("div", { class: "aidlc-composer__section" });
  const board = el("div", { class: "aidlc-composer__section" });
  const output = el("div", { class: "aidlc-composer__bar" });
  const lostBox = el("div", { class: "aidlc-composer__lost" });
  root.replaceChildren(scopesBox, board, output, lostBox);

  function update(patch) {
    state = { ...state, ...patch };
    render();
  }

  function chooseScope(name) {
    const description = state.description;
    state = { ...scopeDefaults(data, name), description };
    render();
  }

  function renderScopes() {
    const scope = findScope(data, state.scope);
    const buttons = el("div", { class: "aidlc-composer__scopes", role: "group", "aria-label": "Scope" });
    for (const s of data.scopes) {
      const button = el("button", {
        type: "button",
        class: "aidlc-composer__scope",
        "aria-pressed": String(s.name === state.scope),
        title: s.description,
      }, [el("code", { text: s.name }), el("span", { class: "aidlc-composer__count", text: String(scopeShown(data, s.name)) })]);
      button.addEventListener("click", () => chooseScope(s.name));
      buttons.append(button);
    }
    scopesBox.replaceChildren(
      step(1, "Pick a scope", "Each button is a ready-made plan for one kind of work; the number is how many stages it runs after setup."),
      buttons,
      el("p", { class: "aidlc-composer__hint" }, [el("strong", { text: `${scope.name}: ` }), scope.description]),
    );
  }

  function renderBoard() {
    const scope = findScope(data, state.scope);
    const columns = el("div", { class: "aidlc-composer__board" });
    for (const phase of data.phases) {
      const stages = data.stages.filter((s) => s.phase === phase.slug);
      if (stages.length === 0) continue;
      const locked = phase.slug === "initialization";
      const running = stages.filter((s) => state.grid[s.slug]).length;
      const head = el(locked ? "div" : "button", {
        type: locked ? undefined : "button",
        class: "aidlc-composer__phase-head",
        title: locked ? "Initialization always runs." : `Tick or clear every ${phase.label} stage`,
      }, [el("span", { text: phase.label }), el("span", { class: "aidlc-composer__count", text: `${running} / ${stages.length}` })]);
      if (!locked) head.addEventListener("click", () => { state = togglePhase(data, state, phase.slug); render(); });
      const list = el("div", { class: "aidlc-composer__stage-list" });
      for (const stage of stages) {
        const id = `aidlc-composer-stage-${stage.slug}`;
        const base = scope.stages[stage.slug] === "EXECUTE";
        const on = state.grid[stage.slug] === true;
        const changed = !locked && base !== on;
        const input = el("input", { type: "checkbox", id, checked: on, disabled: locked });
        input.addEventListener("change", () => update({ grid: { ...state.grid, [stage.slug]: input.checked } }));
        const classes = ["aidlc-composer__stage", on ? "is-on" : "is-off", stage.conditional ? "is-conditional" : "", changed ? "is-changed" : ""];
        list.append(el("label", {
          for: id,
          class: classes.filter(Boolean).join(" "),
          title: [stage.slug, stage.condition].filter(Boolean).join(": "),
        }, [
          input,
          el("span", { class: "aidlc-composer__stage-num", text: stage.number }),
          el("span", { class: "aidlc-composer__stage-name", text: stage.name }),
          stage.perUnit ? el("span", { class: "aidlc-composer__unit", text: "per Unit" }) : null,
          changed ? el("span", { class: "aidlc-composer__tag", text: base ? "skip" : "add" }) : null,
        ]));
      }
      columns.append(el("div", { class: `aidlc-composer__phase aidlc-composer__phase--${phase.slug}` }, [head, list]));
    }
    const reset = el("button", { type: "button", class: "md-button", text: "Reset the stages to the scope defaults" });
    reset.addEventListener("click", () => update({ grid: scopeDefaults(data, state.scope).grid }));
    board.replaceChildren(
      step(2, "Tick or untick stages", "Optional: tailor the plan. Click a phase header to toggle the whole phase. Initialization always runs."),
      columns,
      el("div", { class: "aidlc-composer__legend" }, [
        el("span", {}, [el("i", { class: "aidlc-composer__swatch" }), "ALWAYS stage"]),
        el("span", {}, [el("i", { class: "aidlc-composer__swatch is-dashed" }), "CONDITIONAL stage (may skip at runtime when its condition does not hold)"]),
        el("span", {}, [el("span", { class: "aidlc-composer__unit", text: "per Unit" }), "Repeated for each Unit of Work"]),
      ]),
      reset,
    );
  }

  function renderAdvanced() {
    const scope = findScope(data, state.scope);
    const project = select("aidlc-composer-project", [
      { value: "detect", label: "Let AI-DLC scan the folder" },
      { value: "greenfield", label: "New project" },
      { value: "brownfield", label: "Existing code" },
    ], state.projectType, (value) => update({ projectType: value }));
    const words = (list, fallbackValue) =>
      list.map((value) => ({ value, label: value === fallbackValue ? `${capitalize(value)} (scope default)` : capitalize(value) }));
    const guard = select("aidlc-composer-guard", words(data.flags.guardPolicy, scope.guardPolicy), state.guardPolicy,
      (value) => update({ guardPolicy: value }));
    const depth = select("aidlc-composer-depth", words(data.flags.depth, scope.depth), state.depth,
      (value) => update({ depth: value }));
    const testStrategy = select("aidlc-composer-tests", words(data.flags.testStrategy, defaultTestStrategy(data, state)),
      effectiveTestStrategy(data, state),
      (value) => update({ testStrategy: value === defaultTestStrategy(data, state) ? null : value }));
    const reviewDefault = defaultReview(data, state);
    const review = select("aidlc-composer-review", data.flags.review.map((value) => ({
      value,
      label: `${value === "adversarial" ? "Adversarial (as each stage declares)" : capitalize(value)}${value === reviewDefault ? " (scope default)" : ""}`,
    })), effectiveReview(data, state), (value) => update({ review: value === defaultReview(data, state) ? null : value }));

    const switches = el("fieldset", { class: "aidlc-composer__switches" }, [el("legend", { text: "Switches" })]);
    for (const { key, label } of data.flags.ceremony) {
      const id = `aidlc-composer-${key}`;
      const box = el("input", { type: "checkbox", id, checked: state.ceremony[key] === "on" });
      box.addEventListener("change", () => update({ ceremony: { ...state.ceremony, [key]: box.checked ? "on" : "off" } }));
      const changed = state.ceremony[key] !== scope.ceremony[key];
      switches.append(el("label", { for: id, class: changed ? "is-changed" : undefined }, [box, ` ${label}`]));
    }
    const reset = el("button", { type: "button", class: "md-button", text: "Reset the settings to the scope defaults" });
    reset.addEventListener("click", () => {
      const defaults = scopeDefaults(data, state.scope);
      update({ ...defaults, grid: state.grid, description: state.description });
    });

    const details = el("details", { class: "aidlc-composer__advanced", open: advancedOpen }, [
      el("summary", { text: "Advanced options" }),
      el("div", { class: "aidlc-composer__grid" }, [
        field("Project", project, scope.existingCode ? "This scope is meant for existing code." : undefined),
        field("Guard Policy", guard),
        field("Depth", depth, "How much detail each stage writes."),
        field("Test strategy", testStrategy, state.testStrategy === null && !scope.testStrategy ? "Follows depth." : "How many tests Construction writes."),
        field("Stage reviews", review, "How hard a reviewer agent checks each stage's output."),
      ]),
      switches,
      reset,
    ]);
    details.addEventListener("toggle", () => { advancedOpen = details.open; });
    return details;
  }

  function renderOutput() {
    const command = buildCommand(data, state);
    const summary = planSummary(data, state);
    const { skip, add } = planChanges(data, state);

    const description = el("input", {
      type: "text",
      id: "aidlc-composer-description",
      "aria-label": "What to build",
      placeholder: "What to build, e.g. a Hello World app in JavaScript",
      value: state.description,
    });
    const code = el("code", { text: command });
    description.addEventListener("input", () => {
      state = { ...state, description: description.value };
      code.textContent = buildCommand(data, state);
    });
    const copy = el("button", { type: "button", class: "md-button md-button--primary", text: "Copy" });
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(buildCommand(data, state));
        copy.textContent = "Copied";
      } catch {
        copy.textContent = "Select and copy";
      }
      setTimeout(() => { copy.textContent = "Copy"; }, 1500);
    });

    const counts = [
      `${summary.shown} of ${summary.shownTotal} stages`,
      `${summary.gates} approval gates`,
      `${summary.reviews.adversarial + summary.reviews.advisory} stage reviews`,
    ];
    if (skip.length + add.length > 0) counts.push(`tailored from ${state.scope}: ${add.length} added, ${skip.length} skipped`);

    output.replaceChildren(
      el("div", { class: "aidlc-composer__bar-head" }, [
        step(3, "Copy the command", "and paste it into your agent's chat. The page address keeps this plan, so you can share it as a link."),
        el("span", { class: "aidlc-composer__stats", text: counts.join(" · ") }),
      ]),
      renderAdvanced(),
      el("div", { class: "aidlc-composer__command" }, [description, el("pre", {}, [code]), copy]),
    );
  }

  function renderLost() {
    const { skip, add } = planChanges(data, state);
    const notes = [];
    const scope = findScope(data, state.scope);
    const re = "reverse-engineering";
    if (state.grid[re] && state.projectType === "detect") {
      notes.push("If the folder holds no code yet, Reverse Engineering is skipped when the work is created, so one stage fewer runs.");
    } else if (state.grid[re] && state.projectType === "greenfield") {
      notes.push("On a new project Reverse Engineering is skipped when the work is created; the counts leave it out.");
    }
    if (state.projectType === "greenfield" && scope.existingCode) {
      notes.push(`The ${scope.name} scope is meant for existing code.`);
    }
    const children = notes.map((note) => el("p", { class: "aidlc-composer__hint", text: note }));
    const lost = lostInputs(data, state);
    if (skip.length + add.length > 0 && lost.length === 0) {
      children.push(el("p", { text: "Every stage that runs still gets what it needs from earlier stages." }));
    } else if (lost.length > 0) {
      const list = el("ul");
      for (const gap of lost) {
        const skipped = gap.producers.filter((slug) => skip.includes(slug));
        const from = gap.producers.length === 0
          ? ", which no stage produces"
          : skipped.length > 0
            ? ` from ${skipped.map((slug) => stageName.get(slug)).join(" or ")}, which you skipped`
            : ` from ${gap.producers.map((slug) => stageName.get(slug)).join(" or ")}, which this scope does not run`;
        list.append(el("li", {}, [el("strong", { text: stageName.get(gap.stage) }), " needs ", el("code", { text: gap.artifact }), `${from}.`]));
      }
      children.push(el("h4", { text: "Missing inputs" }), list, el("p", {
        class: "aidlc-composer__hint",
        text: "Tick that stage to keep its output, or go ahead without it: the later stage then works from what there is.",
      }));
    }
    lostBox.replaceChildren(...children);
  }

  function render() {
    renderScopes();
    renderBoard();
    renderOutput();
    renderLost();
    history.replaceState(null, "", `${location.pathname}${location.search}${toHash(data, state)}`);
  }

  // A link pasted into this tab changes the address without loading the page again. An address that
  // names no scope, such as a heading of this page, leaves the plan as it is.
  window.addEventListener("hashchange", () => {
    const name = new URLSearchParams(location.hash.slice(1)).get("scope");
    if (!data.scopes.some((s) => s.name === name)) return;
    state = { ...fromHash(data, location.hash, fallback), description: state.description };
    advancedOpen ||= changesSettings();
    render();
  });

  render();
}

async function start() {
  const root = document.getElementById("aidlc-composer");
  if (!root) return;
  try {
    const response = await fetch(DATA_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    root.dataset.version = data.version;
    mount(root, data);
  } catch (err) {
    root.replaceChildren(el("p", {
      class: "admonition warning",
      text: `The composer data could not be loaded (${err.message}). ` +
        "In a local preview, run `bun scripts/docs-composer-data.ts` first.",
    }));
  }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
else start();
