/**
 * Gato's Card Tools
 *
 * Returning cards to their deck, for tables that draw from shared decks (critical hit / fumble decks…).
 *
 * 1. Placement. Foundry draws from the top of a deck = the undrawn card with the lowest `sort`. A card that goes
 *    back (Cards#recall on a hand/pile, Card#recall, or Cards#pass into its origin deck) keeps its old `sort`, which
 *    is lower than every card still in the deck, so it becomes the next card drawn. The `returnCards` / `passCards`
 *    hooks hand us the pending update arrays by reference; we add `sort` values that slip the returned cards in among
 *    the undrawn ones (at random, or at the bottom) before Foundry writes them.
 * 2. One card at a time. Core only returns a whole stack. `returnCards(stack, ids)` does the same work for chosen
 *    cards and fires the same `returnCards` hook.
 * 3. Buttons. Hand Mini Bar cards (bar and stack window) get a small "back to deck" button, every bar gets a
 *    "all back to deck" button, and the core hand/pile sheet gets a per-card control.
 * 4. A user who owns the hand but not the deck is relayed to the active GM through gatos-lib's socket.
 */
import { defineModule, libActive, createSocket, assertOwner } from "./lib.js";

const MODULE_ID = "gatos-card-tools";
const mod = defineModule(MODULE_ID, { langPrefix: "GATOSCARD" });
let socket = null;

const CARD_SELECTOR = ".hand-mini-bar-card, .hand-mini-bar-window-card";
const RETURN_CLASS = "gatos-card-return";
const RETURN_ALL_CLASS = "gatos-card-return-all";

/* -------------------------------------------- */
/*  Placement                                   */
/* -------------------------------------------- */

/**
 * New `sort` values for a deck's undrawn cards once `returning` cards come back. Pure.
 * @param {{id: string, sort: number}[]} undrawn  Undrawn cards of the deck, the returning ones excluded.
 * @param {string[]} returning                    Ids of the cards coming back.
 * @param {"shuffle"|"bottom"|"top"} mode
 * @param {() => number} [rand]
 * @returns {Map<string, number>|null}            id → sort, or null when nothing should change ("top").
 */
export function planPlacement(undrawn, returning, mode, rand = Math.random) {
  if (mode === "top" || !returning.length) return null;
  const order = [...undrawn].sort((a, b) => a.sort - b.sort).map((c) => c.id);
  for (const id of returning) {
    if (mode === "bottom") order.push(id);
    else order.splice(Math.floor(rand() * (order.length + 1)), 0, id);
  }
  return new Map(order.map((id, i) => [id, i]));
}

/** Add placement to a pending update array of one deck (mutated in place). */
function placeReturns(deck, updates) {
  const mode = mod.setting("placement") ?? "shuffle";
  if (!deck || deck.type !== "deck" || !Array.isArray(updates)) return;
  const returning = updates.filter((u) => u?._id && u.drawn === false).map((u) => u._id);
  if (!returning.length) return;
  const coming = new Set(returning);
  const undrawn = deck.cards.filter((c) => !c.drawn && !coming.has(c.id)).map((c) => ({ id: c.id, sort: c.sort }));
  const plan = planPlacement(undrawn, returning, mode);
  if (!plan) return;
  for (const u of updates) if (coming.has(u._id)) u.sort = plan.get(u._id);
  for (const c of undrawn) {
    const sort = plan.get(c.id);
    if (sort !== c.sort) updates.push({ _id: c.id, sort });
  }
}

/* -------------------------------------------- */
/*  Returning                                   */
/* -------------------------------------------- */

/**
 * Cards of `stack` (all, or the given ids) that can go back to an origin deck. Read the origin id from the source
 * data: a player who may not see the deck gets `card.origin === null`, but the GM can still put the card back.
 */
function returnable(stack, ids) {
  if (!stack || stack.type === "deck") return [];
  const cards = ids ? ids.map((id) => stack.cards.get(id)).filter(Boolean) : stack.cards.contents;
  return cards.filter((c) => {
    const originId = c._source.origin;
    return originId && originId !== stack.id && (game.user.isGM ? !!c.origin : true);
  });
}

/** Can this client write everything a return of these cards touches? */
function canReturnDirectly(stack, cards, user = game.user) {
  if (!stack?.testUserPermission(user, "OWNER")) return false;
  return cards.every((c) => c.origin?.testUserPermission(user, "OWNER"));
}

function postNotification(stack, content) {
  const messageData = {
    style: CONST.CHAT_MESSAGE_STYLES.OTHER,
    speaker: { user: game.user },
    content: `<div class="cards-notification flexrow">
      <img class="icon" src="${foundry.utils.escapeHTML(stack.thumbnail ?? stack.img ?? "")}" alt="${foundry.utils.escapeHTML(stack.name)}">
      <p>${content}</p>
    </div>`,
  };
  ChatMessage.implementation.applyRollMode(messageData, "roll");
  return ChatMessage.implementation.create(messageData);
}

/**
 * Return cards of a hand or pile to the decks they came from (shuffled in, see placeReturns).
 * Runs locally; use requestReturn() from UI so non-owners of the deck are relayed to the GM.
 * @param {Cards} stack
 * @param {string[]|null} [ids]  null = every card (same as Cards#recall)
 * @param {object} [options]
 * @param {boolean} [options.chatNotification=true]
 * @param {string} [options.byName]  Name of the user who asked, when run by the GM for someone else.
 * @returns {Promise<number>} number of cards returned
 */
export async function returnCards(stack, ids = null, { chatNotification = true, byName = null } = {}) {
  const cards = returnable(stack, ids);
  if (!cards.length) return 0;

  const toUpdate = {};
  const fromDelete = [];
  for (const card of cards) {
    if (card.origin.cards.get(card.id)) (toUpdate[card.origin.id] ??= []).push({ _id: card.id, drawn: false });
    fromDelete.push(card.id);
  }
  const allowed = Hooks.call("returnCards", stack, cards, { toUpdate, fromDelete });
  if (allowed === false) return 0;

  // Message text before the cards are gone.
  let text = "";
  if (chatNotification) {
    if (cards.length === 1) {
      const card = cards[0];
      const name = card.face === null ? mod.L("FaceDown") : foundry.utils.escapeHTML(card.name);
      text = mod.L("ReturnedOne", { link: stack.link, card: name, deck: card.origin.link });
    } else {
      text = mod.L("ReturnedMany", { link: stack.link, number: cards.length });
    }
    if (byName) text += ` <span class="gatos-card-by">(${foundry.utils.escapeHTML(byName)})</span>`;
  }

  await Promise.all([
    ...Object.entries(toUpdate).map(([deckId, updates]) => game.cards.get(deckId)?.updateEmbeddedDocuments("Card", updates)),
    stack.deleteEmbeddedDocuments("Card", fromDelete),
  ]);
  if (chatNotification) await postNotification(stack, text);
  return cards.length;
}

/** Return cards, relaying to the GM when this user may not write the deck. */
export async function requestReturn(stack, ids = null) {
  const cards = returnable(stack, ids);
  if (!cards.length) {
    ui.notifications.info(mod.L("NothingToReturn"));
    return 0;
  }
  if (canReturnDirectly(stack, cards)) return returnCards(stack, ids);
  if (!stack.testUserPermission(game.user, "OWNER")) {
    ui.notifications.warn(mod.L("NotOwner"));
    return 0;
  }
  const res = await socket.request("return", { uuid: stack.uuid, ids });
  if (!res.ok) {
    ui.notifications.warn(res.code === "noGM" ? mod.L("NoGM") : mod.L("Failed"));
    return 0;
  }
  return res.data ?? 0;
}

/** Ask, then return every card of the stack. */
async function confirmReturnAll(stack) {
  const cards = returnable(stack, null);
  if (!cards.length) {
    ui.notifications.info(mod.L("NothingToReturn"));
    return;
  }
  const ok = await foundry.applications.api.DialogV2.confirm({
    window: { title: mod.L("ReturnAll"), icon: "fa-solid fa-rotate-left" },
    content: `<p>${mod.L("ReturnAllConfirm", { name: foundry.utils.escapeHTML(stack.name), number: cards.length })}</p>`,
    rejectClose: false,
  });
  if (ok) await requestReturn(stack, null);
}

/* -------------------------------------------- */
/*  UI                                          */
/* -------------------------------------------- */

function makeReturnButton(tag = "a") {
  const btn = document.createElement(tag);
  btn.className = RETURN_CLASS;
  btn.dataset.tooltip = mod.L("ReturnOne");
  btn.setAttribute("aria-label", mod.L("ReturnOne"));
  btn.draggable = false;
  btn.innerHTML = `<i class="fa-solid fa-rotate-left" inert></i>`;
  return btn;
}

/** Hand Mini Bar card (bar or stack window): add the per-card button. */
function decorateMiniBarCard(el) {
  if (el.querySelector(`:scope > .${RETURN_CLASS}`)) return;
  const stack = game.cards.get(el.dataset.cardsId);
  const card = stack?.cards.get(el.dataset.cardId);
  if (!card || !returnable(stack, [card.id]).length) return;
  if (!stack.testUserPermission(game.user, "OWNER")) return;
  const btn = makeReturnButton("div");
  const stop = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
  };
  btn.addEventListener("click", (ev) => {
    stop(ev);
    document.querySelectorAll(".card-description-popup").forEach((p) => p.remove());
    requestReturn(stack, [card.id]);
  });
  btn.addEventListener("contextmenu", stop);
  btn.addEventListener("dblclick", stop);
  el.append(btn);
}

/** The Cards stack shown in one Hand Mini Bar hand element. */
function miniBarStack(handEl) {
  const bars = globalThis.HandMiniBarModule?.handMiniBarList ?? [];
  const bar = bars.find((b) => handEl.id === `hand-mini-bar-hand-${b.id}`);
  if (bar?.currentCards) return bar.currentCards;
  return game.cards.get(handEl.querySelector("[data-cards-id]")?.dataset.cardsId) ?? null;
}

/** Hand Mini Bar hand: add the "all back to deck" button next to draw / pass. */
function decorateMiniBarHand(handEl) {
  const actions = handEl.querySelector(".hand-mini-bar-actions");
  if (!actions || handEl.querySelector(`.${RETURN_ALL_CLASS}`)) return;
  const btn = document.createElement("div");
  btn.className = RETURN_ALL_CLASS;
  btn.dataset.tooltip = mod.L("ReturnAll");
  btn.setAttribute("aria-label", mod.L("ReturnAll"));
  btn.innerHTML = `<i class="fa-solid fa-rotate-left" inert></i>`;
  btn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    const stack = miniBarStack(handEl);
    if (!stack) return ui.notifications.warn(mod.L("NoHand"));
    confirmReturnAll(stack);
  });
  btn.addEventListener("mousedown", (ev) => ev.stopPropagation());
  actions.after(btn);
}

function scan(root) {
  if (!root?.querySelectorAll) return;
  if (root.matches?.(CARD_SELECTOR)) decorateMiniBarCard(root);
  if (root.matches?.(".hand-mini-bar-hand")) decorateMiniBarHand(root);
  root.querySelectorAll(CARD_SELECTOR).forEach(decorateMiniBarCard);
  root.querySelectorAll(".hand-mini-bar-hand").forEach(decorateMiniBarHand);
}

function watchMiniBar() {
  if (!game.modules.get("hand-mini-bar")?.active) return;
  scan(document.body);
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) scan(node);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

/** Core hand / pile sheet: a per-card control next to "Play". */
function decorateCardsSheet(app, element) {
  const stack = app.document;
  if (!stack || stack.type === "deck" || stack.pack) return;
  if (!stack.testUserPermission(game.user, "OWNER")) return;
  const root = element instanceof HTMLElement ? element : element?.[0];
  root?.querySelectorAll("ol.cards li[data-card-id]").forEach((li) => {
    const controls = li.querySelector(".controls");
    if (!controls || controls.querySelector(`.${RETURN_CLASS}`)) return;
    const id = li.dataset.cardId;
    if (!returnable(stack, [id]).length) return;
    const btn = makeReturnButton("a");
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      requestReturn(stack, [id]);
    });
    controls.prepend(btn);
  });
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

Hooks.once("init", () => {
  if (!libActive()) {
    Hooks.once("ready", () => ui.notifications.error(mod.L("NeedLib"), { permanent: true }));
    return;
  }
  game.settings.register(MODULE_ID, "placement", {
    name: "GATOSCARD.Settings.placement.name",
    hint: "GATOSCARD.Settings.placement.hint",
    scope: "world",
    config: true,
    type: String,
    default: "shuffle",
    choices: {
      shuffle: "GATOSCARD.Settings.placement.shuffle",
      bottom: "GATOSCARD.Settings.placement.bottom",
      top: "GATOSCARD.Settings.placement.top",
    },
  });

  // Core Cards#recall (hand/pile) and our returnCards: updates per origin deck.
  Hooks.on("returnCards", (stack, cards, { toUpdate }) => {
    for (const [deckId, updates] of Object.entries(toUpdate ?? {})) placeReturns(game.cards.get(deckId), updates);
  });
  // Cards#pass / Card#pass into the deck a card came from.
  Hooks.on("passCards", (from, to, { toUpdate }) => {
    if (to?.type === "deck") placeReturns(to, toUpdate);
  });

  Hooks.on("renderCardsConfig", decorateCardsSheet);
});

Hooks.once("ready", () => {
  if (!libActive()) return;
  socket = createSocket(mod);
  socket.registerHandler("return", async ({ uuid, ids }, user) => {
    const stack = await fromUuid(uuid);
    if (!(stack instanceof Cards)) throw new Error(`not a Cards stack: ${uuid}`);
    assertOwner(user, stack);
    const list = Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : null;
    return { ok: true, data: await returnCards(stack, list, { byName: user.id === game.user.id ? null : user.name }) };
  });
  socket.init();
  watchMiniBar();
  mod.exposeApi({ returnCards, requestReturn, planPlacement });
  mod.log("ready");
});
