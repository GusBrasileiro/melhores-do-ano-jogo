'use strict';

// Estado da prenda fica no mesmo arquivo de estado da partida.
module.exports = function createPrendas({ state, currentCat, publicPlayer, save, broadcast, now = Date.now }) {
  const DECISION_MS = 10000;
  const IDEAS_MS = Number(process.env.IDEAS_MS) || 30000;

  function current() {
    const s = state();
    return s.phase === 'reveal' && s.prenda && s.prenda.catIdx === s.catIdx ? s.prenda : null;
  }

  function begin() {
    const s = state();
    if (s.phase !== 'reveal' || !s.revealShown || current()) return false;
    const cat = currentCat();
    if (!cat) return false;
    const winners = (s.results[cat.id]?.winners || []).filter(id => s.players[id]);
    s.prenda = {
      catIdx: s.catIdx,
      stage: winners.length ? 'decide' : 'complete',
      deadline: winners.length ? now() + DECISION_MS : null,
      winners,
      decisions: {},
      ideas: {},
      choices: {}
    };
    return true;
  }

  function advance(p) {
    if (p.stage === 'decide') {
      const accepted = p.winners.some(id => p.decisions[id] === true);
      p.stage = accepted ? 'ideas' : 'complete';
      p.deadline = accepted ? now() + IDEAS_MS : null;
    } else if (p.stage === 'ideas') {
      const accepted = p.winners.some(id => p.decisions[id] === true);
      p.stage = accepted && Object.keys(p.ideas).length ? 'choose' : 'complete';
      p.deadline = null;
    } else if (p.stage === 'choose') {
      p.stage = 'complete';
      p.deadline = null;
    }
  }

  function tick() {
    const p = current();
    if (!p || !p.deadline || now() < p.deadline) return false;
    advance(p);
    save();
    broadcast();
    return true;
  }

  function fail(message, status = 409) {
    const e = new Error(message);
    e.status = status;
    throw e;
  }

  function action(player, body) {
    const s = state();
    const p = current();
    if (!p || body.catIdx !== s.catIdx) fail('Esta etapa já mudou.');
    // Um pedido recebido depois do prazo não altera a etapa encerrada.
    if (p.deadline && now() >= p.deadline) {
      tick();
      fail('O tempo desta etapa terminou.');
    }
    const id = player.id;
    if (body.action === 'decide') {
      if (p.stage !== 'decide' || !p.winners.includes(id)) fail('Você não pode decidir nesta etapa.', 403);
      if (Object.hasOwn(p.decisions, id)) fail('Você já decidiu.');
      if (typeof body.accept !== 'boolean') fail('Decisão inválida.', 400);
      p.decisions[id] = body.accept;
      if (p.winners.every(w => Object.hasOwn(p.decisions, w))) advance(p);
    } else if (body.action === 'idea') {
      if (p.stage !== 'ideas') fail('O tempo de sugestões terminou.');
      if (p.decisions[id] === true) fail('Quem vai fazer a prenda não pode enviar ideias.', 403);
      const idea = String(body.text || '').replace(/\s+/g, ' ').trim();
      if (!idea || idea.length > 160) fail('Escreva uma ideia de até 160 caracteres.', 400);
      p.ideas[id] = idea;
    } else if (body.action === 'choose') {
      if (p.stage !== 'choose' || p.decisions[id] !== true) fail('Você não pode escolher agora.', 403);
      if (Object.hasOwn(p.choices, id)) fail('Você já escolheu.');
      if (!Object.hasOwn(p.ideas, body.ideaId)) fail('Sugestão inválida.', 400);
      p.choices[id] = body.ideaId;
      if (p.winners.filter(w => p.decisions[w] === true).every(w => Object.hasOwn(p.choices, w))) advance(p);
    } else fail('Ação inválida.', 400);
  }

  function skip() {
    const p = current();
    if (!p || p.stage !== 'choose') fail('Não há escolha pendente.');
    advance(p);
  }

  function ready() {
    const p = current();
    return !!p && p.stage === 'complete';
  }

  function view(id, host = false) {
    const p = current();
    if (!p) return null;
    const s = state();
    const out = {
      stage: p.stage, deadline: p.deadline, serverNow: now(),
      winnerCount: p.winners.length,
      decidedCount: Object.keys(p.decisions).length,
      ideaCount: Object.keys(p.ideas).length,
      pendingCount: p.winners.filter(w => p.decisions[w] === true && !Object.hasOwn(p.choices, w)).length
    };
    if (host) return out;
    const winner = p.winners.includes(id);
    out.winner = winner;
    out.decision = winner && Object.hasOwn(p.decisions, id) ? p.decisions[id] : null;
    out.canSuggest = p.stage === 'ideas' && p.decisions[id] !== true;
    out.myIdea = p.ideas[id] || '';
    out.canChoose = p.stage === 'choose' && p.decisions[id] === true && !Object.hasOwn(p.choices, id);
    if (out.canChoose) out.ideas = Object.entries(p.ideas).map(([key, text]) => ({ id: key, text }));
    if (Object.hasOwn(p.choices, id)) {
      out.chosen = p.ideas[p.choices[id]];
      const cat = currentCat();
      out.voters = Object.entries(s.votes[cat.id] || {})
        .filter(([, candidate]) => candidate === id)
        .map(([voter]) => s.players[voter]?.name).filter(Boolean);
    }
    return out;
  }

  function recover() {
    const s = state();
    if (s.phase === 'reveal' && s.revealShown && !current()) {
      if (begin()) { save(); broadcast(); }
    }
    tick();
  }

  return { begin, tick, action, skip, ready, view, recover };
};
