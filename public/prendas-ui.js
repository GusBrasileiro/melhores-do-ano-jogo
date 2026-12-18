(() => {
  'use strict';
  const h = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const style = document.createElement('style');
  style.textContent = `
    .pr-panel{min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;text-align:center;padding:24px;box-sizing:border-box}
    .pr-panel h2{font-size:clamp(1.8rem,5vw,4rem);line-height:1.12}
    .pr-panel p{max-width:40ch;color:var(--mut,#aaa);line-height:1.5}
    .pr-panel .btn{min-height:46px}
    .pr-actions{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}
    .pr-clock{font-size:2rem;font-weight:800;font-variant-numeric:tabular-nums}
    .pr-field{width:min(440px,100%);font:inherit;color:var(--txt,#fff);background:var(--glass,#222);border:1px solid var(--stroke,#666);border-radius:14px;padding:14px;box-sizing:border-box}
    .pr-list{display:flex;flex-direction:column;gap:10px;width:min(480px,100%);max-height:45vh;overflow:auto}
    .pr-list button{text-align:left;white-space:normal}
    .pr-note{color:var(--mut,#aaa);font-size:.95rem}
    .pr-error{color:#ff7777;min-height:1em}
  `;
  document.head.appendChild(style);
  let offset = 0;
  const panel = content => `<div class="pr-panel fade-in">${content}</div>`;
  const clock = () => '<div class="pr-clock" id="prClock" aria-live="off"></div>';
  function syncClock() {
    const p = S && S.prenda;
    if (p) offset = p.serverNow - Date.now();
    else if (S?.serverNow) offset = S.serverNow - Date.now();
  }
  function showClock() {
    const el = document.getElementById('prClock');
    if (!el || !S?.prenda?.deadline) return;
    const sec = Math.max(0, Math.ceil((S.prenda.deadline - (Date.now() + offset)) / 1000));
    el.textContent = sec + 's';
  }
  setInterval(showClock, 150);

  if (location.pathname === '/host') {
    const originalState = onState;
    let lastStage = '';
    onState = function() {
      syncClock();
      const k = S?.prenda?.stage || '';
      if (k !== lastStage) { curKey = ''; lastStage = k; }
      originalState();
      showClock();
      updateVoteClock();
    };
    const old = views.reveal;
    const labels = {
      decide: 'Os vencedores estão decidindo se aceitam uma prenda.',
      ideas: 'Os participantes que não vão fazer a prenda podem enviar ideias.',
      choose: 'Os vencedores que aceitaram estão escolhendo uma prenda.',
      complete: 'Etapa encerrada. Libere a próxima votação quando todos estiverem prontos.'
    };
    views.reveal = {
      html() {
        const p = S.prenda;
        if (!p) return old.html();
        const names = (S.result?.winners || []).map(w => w.name).join(', ');
        return panel(`<div class="eyebrow">${h(S.cat.title)}</div>
          <h2>🏆 ${h(names || 'Sem vencedor')}</h2>
          <p>${h(labels[p.stage] || '')}</p>
          ${p.deadline ? clock() : ''}
          <div class="pr-note" id="prCount"></div>
          <div class="pr-actions">
          ${p.stage === 'choose' ? '<button class="btn ghost" id="prSkip">Encerrar escolhas pendentes</button>' : ''}
          ${p.stage === 'complete' ? `<button class="btn big" id="prNext">Dar OK e ${S.cat.num >= S.cat.total ? 'ver ranking' : 'seguir para próxima votação'} →</button>` : ''}
          </div>`);
      },
      mount() {
        if (!S.prenda) return old.mount && old.mount();
        const next = document.getElementById('prNext');
        if (next) { next.onclick = nextCat; primary = nextCat; }
        const skip = document.getElementById('prSkip');
        if (skip) skip.onclick = () => { if (confirm('Encerrar as escolhas pendentes?')) post('prenda-skip', { catIdx: S.catIdx }); };
        this.update();
      },
      update() {
        if (!S.prenda) return old.update && old.update();
        const p = S.prenda, el = document.getElementById('prCount');
        if (el) el.textContent = p.stage === 'decide' ? `${p.decidedCount}/${p.winnerCount} decidiram`
          : p.stage === 'ideas' ? `${p.ideaCount} sugestões recebidas`
          : p.stage === 'choose' ? `${p.pendingCount} escolhas pendentes` : '';
      }
    };
    function updateVoteClock() {
      let el = document.getElementById('hostVoteClock');
      if (S?.phase !== 'voting') { if (el) el.remove(); return; }
      if (!el) {
        const target = document.querySelector('.h-vote .faltam');
        if (!target) return;
        el = document.createElement('div'); el.id = 'hostVoteClock'; target.after(el);
      }
      const seconds = S.votingDeadline ? Math.max(0, Math.ceil((S.votingDeadline - Date.now() - offset) / 1000)) : 0;
      el.textContent = seconds ? `Tempo de votação · ${seconds}s` : 'Tempo de votação encerrado';
      const force = document.getElementById('btnForce');
      if (force) force.disabled = seconds > 0;
    }
    setInterval(updateVoteClock, 250);
    return;
  }

  const originalPick = pickView;
  pickView = function() {
    const p = S?.prenda;
    if (S?.me && S.phase === 'voting' && !S.hasVoted && S.votingDeadline && Date.now() + offset >= S.votingDeadline) return 'pr_expired';
    if (!p || !S.me) return originalPick();
    if (p.stage === 'decide' && p.winner && p.decision === null) return 'pr_decide';
    if (p.stage === 'ideas' && p.canSuggest) return 'pr_ideas';
    if (p.stage === 'ideas' && !p.canSuggest) return 'pr_wait';
    if (p.stage === 'choose' && p.canChoose) return 'pr_choose';
    if (p.chosen && p.voters) return 'pr_done';
    return originalPick();
  };
  async function act(action, data) {
    return api('/api/prenda', { pid: creds.id, token: creds.token, catIdx: S.catIdx, action, ...data });
  }
  function bindAction(selector, action, data) {
    document.querySelectorAll(selector).forEach(b => {
      b.onclick = async () => {
        b.disabled = true;
        try { await act(action, data(b)); }
        catch (e) { toast(e.message); }
        finally { b.disabled = false; }
      };
    });
  }
  views.pr_expired = {
    render() { return panel('<h2>Tempo de votação encerrado</h2><p>Aguarde o anfitrião revelar o resultado.</p>'); }
  };
  views.pr_decide = {
    render() {
      return panel(`<div class="eyebrow">Você venceu!</div><h2>Topa uma prenda?</h2>
        <p>Escolha uma prenda para descobrir quem votou em você.</p>${clock()}
        <div class="pr-actions"><button class="btn" id="prYes">Topo!</button><button class="btn ghost" id="prNo">Pular</button></div>`);
    },
    mount() {
      bindAction('#prYes,#prNo', 'decide', b => ({accept: b.id === 'prYes'}));
      showClock();
    }
  };
  views.pr_wait = {
    render() {
      return panel(`<div class="eyebrow">Sua prenda</div><h2>Aguarde as ideias</h2>
        <p>Os outros participantes estão enviando desafios para você escolher.</p>${clock()}`);
    },
    mount() { showClock(); }
  };
  views.pr_ideas = {
    render() {
      return panel(`<div class="eyebrow">Ideias de prenda</div><h2>Qual é o desafio?</h2>
        <p>Escreva uma ideia para o vencedor escolher.</p>${clock()}
        <textarea class="pr-field" id="prIdea" maxlength="160" rows="3" placeholder="Escreva sua ideia…">${h(S.prenda.myIdea || '')}</textarea>
        <button class="btn" id="prSend">Enviar ideia</button><div class="pr-note" id="prStatus"></div>`);
    },
    mount() {
      const b = document.getElementById('prSend');
      b.onclick = async () => {
        const text = document.getElementById('prIdea').value.trim();
        if (!text) return toast('Escreva uma ideia primeiro.');
        b.disabled = true;
        try { await act('idea', { text }); document.getElementById('prStatus').textContent = 'Ideia enviada!'; b.textContent = 'Atualizar ideia'; }
        catch (e) { toast(e.message); }
        finally { b.disabled = false; }
      };
      showClock();
    }
  };
  views.pr_choose = {
    render() {
      return panel(`<div class="eyebrow">Sua prenda</div><h2>Escolha um desafio</h2>
        <p>Ao escolher, você descobrirá quem votou em você.</p>
        <div class="pr-list">${(S.prenda.ideas || []).map(i => `<button class="btn ghost prChoice" data-id="${h(i.id)}">${h(i.text)}</button>`).join('')}</div>`);
    },
    mount() { bindAction('.prChoice', 'choose', b => ({ ideaId: b.dataset.id })); }
  };
  views.pr_done = {
    render() {
      const p = S.prenda;
      return panel(`<div class="eyebrow">Prenda escolhida</div><h2>🎉 ${h(p.chosen)}</h2>
        <p>Quem votou em você</p><h3>${h((p.voters || []).join(', ') || 'Nenhum voto encontrado')}</h3>
        <p>Faça a prenda e aguarde o anfitrião liberar a próxima etapa.</p>`);
    }
  };
  const originalState = onState;
  function showVoters() {
    const last = S?.lastVoters;
    const parent = document.querySelector('#app .vhead, #app .center-col, #app .pr-panel');
    let box = document.getElementById('lastVoters');
    if (!last || !parent) { if (box) box.remove(); return; }
    if (!box) { box = document.createElement('div'); box.id = 'lastVoters'; parent.appendChild(box); }
    const key = JSON.stringify(last);
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    box.style.cssText = 'padding:10px 12px;margin:8px auto 0;border:1px solid var(--stroke);border-radius:14px;background:var(--glass);text-align:center;font-size:.88rem;line-height:1.35;max-width:100%;overflow-wrap:anywhere';
    box.innerHTML = `<div class="pr-note">Quem votou em você · ${h(last.title)}</div><strong>${h(last.names.join(', ') || 'Ninguém votou em você')}</strong>`;
  }
  function voteClock() {
    const el = document.getElementById('playerVoteClock');
    if (el && S?.votingDeadline) {
      const seconds = Math.max(0, Math.ceil((S.votingDeadline - Date.now() - offset) / 1000));
      el.textContent = seconds ? `Tempo de votação · ${seconds}s` : 'Tempo de votação encerrado';
    }
  }
  onState = function() {
    syncClock(); originalState(); showClock(); showVoters();
    if (S?.phase === 'voting') {
      const parent = document.querySelector('#app .vhead, #app .center-col');
      if (parent && !document.getElementById('playerVoteClock')) {
        const el = document.createElement('div'); el.id = 'playerVoteClock'; el.className = 'pr-note'; parent.prepend(el);
      }
      voteClock();
    }
  };
  setInterval(() => {
    voteClock();
    if (S?.phase === 'voting' && S.me && !S.hasVoted && S.votingDeadline &&
        Date.now() + offset >= S.votingDeadline && !document.querySelector('#app [data-vote-expired]')) {
      onState();
      const panel = document.querySelector('#app .pr-panel');
      if (panel) panel.dataset.voteExpired = 'true';
    }
  }, 250);
})();
