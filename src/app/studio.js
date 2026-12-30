// Studio — 답변 하나를 분석해서 칸별로 확인·수정하고 그린다.
// 오른쪽 칸 구성이 NAI 요청 모양 그대로다:
//   상단 고정 바     = Steps · Guidance · Rescale · 샘플러 · 노이즈 · 퀄리티 · UC · 좌표 (항상 노출)
//   베이스 프롬프트   = 스타일(평소 1줄 접힘) + 장면(AI)    → base_caption
//   캐릭터 프롬프트   = 인물마다 한 칸                      → char_captions[]
//   하단 고정 푸터   = 중요 경고 + 긍정/네거티브 2줄 토큰 게이지 + 해상도·시드 고정·생성
const Studio = (() => {
    'use strict';
    const { esc, icon } = Kit;

    let s = null;                 // 열린 스튜디오 하나
    const drafts = new Map();     // 실수로 닫아도 고치던 내용을 메시지별로 기억
    let subCache = null;          // { tierName, active, anlas, delta }
    let subFetching = false;

    const busy = () => Boolean(s && s.phase !== 'idle');
    const v5 = () => Models.isV5(s.model);
    const swatch = i => `k-${i % 6}`;

    const GEN_COMPARE_KEYS = ['size', 'steps', 'scaleV5', 'scaleV45', 'rescaleV5', 'rescaleV45', 'sampler', 'noise', 'ucPreset', 'qualityV45', 'qualityV5', 'useCoords'];
    const PANEL_W_KEY = 'cp_studio_panel_w';
    const DEFAULT_PANEL_W = 484;

    function loadPanelW() {
        try { const n = Number(localStorage.getItem(PANEL_W_KEY)); return Number.isFinite(n) && n >= 360 ? n : 0; } catch (_) { return 0; }
    }
    function savePanelW(w) {
        try { if (w) localStorage.setItem(PANEL_W_KEY, String(Math.round(w))); else localStorage.removeItem(PANEL_W_KEY); } catch (_) { /* 무시 */ }
    }

    function isGenDirty() {
        if (!s) return false;
        const p = Prefs.get();
        if (s.model !== p.model) return true;
        return GEN_COMPARE_KEYS.some(k => String(s.gen[k] ?? '') !== String(p.gen[k] ?? ''));
    }

    function anlasHtml() {
        if (subFetching && !subCache) return `<span class="anlas-dot"></span><span>Anlas…</span>`;
        if (!subCache) return `<span>Anlas 확인</span>`;
        const warn = !subCache.active || subCache.anlas < 100;
        const delta = subCache.delta ? `<span class="anlas-delta">(${subCache.delta > 0 ? `+${subCache.delta}` : subCache.delta})</span>` : '';
        return `<span class="anlas-dot"></span><span class="anlas-tier">${esc(subCache.tierName)} ·</span><span>${subCache.anlas.toLocaleString()} Anlas</span>${delta}${warn && !subCache.active ? '<span>(비활성)</span>' : ''}`;
    }

    function paintHeaderRight() {
        if (!s?.win) return;
        const warn = subCache && (!subCache.active || subCache.anlas < 100);
        s.win.right(`
            <button type="button" class="anlas-pill${warn ? ' is-warn' : ''}" data-do="refresh-anlas" data-anlas title="NovelAI 구독 등급 · 남은 Anlas (클릭하면 새로고침)">${anlasHtml()}</button>
            <select class="dropdown" data-model style="width:auto">${Kit.options(Models.list().map(m => [m.id, `NAI ${m.label}`]), s.model)}</select>
            <button class="iconbutton" data-do="gallery" title="삽화 갤러리">${icon.photo}</button>
            <button class="iconbutton" data-do="settings" title="설정">${icon.cog}</button>`);
    }

    async function refreshAnlas(toastOnDone = false) {
        const key = Prefs.keys().naiKey;
        if (!key || subFetching) return;
        subFetching = true;
        const pill = s?.win?.el.querySelector('[data-anlas]');
        if (pill && !subCache) pill.innerHTML = anlasHtml();
        try {
            const prev = subCache?.anlas;
            const next = await Nai.subscription(key);
            if (next) {
                const delta = prev != null && prev !== next.anlas ? next.anlas - prev : (toastOnDone ? 0 : subCache?.delta || 0);
                subCache = { ...next, delta };
                if (toastOnDone) Kit.toast({ title: `${next.tierName} · ${next.anlas.toLocaleString()} Anlas`, kind: 'ok', body: next.active ? 'NovelAI 구독 잔액을 새로고침했어요.' : '구독이 비활성 상태예요.' });
            }
        } catch (err) {
            if (toastOnDone) Engine.report(err, 'Anlas 조회 실패');
        } finally {
            subFetching = false;
            paintHeaderRight();
        }
    }

    function open(markdown) {
        const messageKey = Site.keyOf(markdown);
        const existing = Kit.windows.get('studio');
        if (s && existing && s.messageKey === messageKey) { existing.raise(); return; }
        if (s) existing?.close();
        const p = Prefs.get();
        s = {
            roomId: Site.room(), messageKey, markdown,
            paragraphs: Site.paragraphs(markdown),
            state: null, model: p.model, gen: { ...p.gen, seed: '' },
            seedLocked: false, showStyle: false,
            styleEdited: false, dirty: false, restored: false, showMore: false,
            phase: 'idle', phaseText: '', error: '', controller: null,
            rec: null, view: -1, request: ''
        };
        const me = s;
        s.win = Kit.window({
            id: 'studio', cls: 'studio', title: '삽화 스튜디오',
            onClose: () => {
                if (me.phase === 'analyzing') me.controller?.abort();
                if (me.state && me.dirty) {
                    drafts.set(me.messageKey, {
                        state: Engine.copy(me.state),
                        model: me.model,
                        gen: { ...me.gen },
                        seedLocked: me.seedLocked,
                        styleEdited: me.styleEdited
                    });
                }
                if (s === me) s = null;
            }
        });
        const savedPanelW = loadPanelW();
        if (savedPanelW) s.win.el.style.setProperty('--panel-w', `${savedPanelW}px`);
        paintHeaderRight();
        wire(s.win.el);
        refreshAnlas(false);
        start(s);
    }

    async function start(me) {
        me.rec = (await Engine.records(me.roomId)).get(me.messageKey) || null;
        if (s !== me) return;
        const shots = me.rec?.history || [];
        if (shots.length) me.view = me.rec.index;
        const draft = drafts.get(me.messageKey);
        if (draft) {
            Object.assign(me, {
                state: draft.state,
                model: draft.model || me.model,
                seedLocked: Boolean(draft.seedLocked),
                styleEdited: draft.styleEdited,
                dirty: true,
                restored: true
            });
            me.gen = { ...me.gen, ...draft.gen };
            paintHeaderRight();
            draw();
        } else if (shots.length) {
            const shown = shots[me.rec.index];
            const curStyle = Prefs.styleFor();
            me.state = Engine.copy(shown.state);
            me.state.style = { pos: curStyle.pos, neg: curStyle.neg };
            me.state.refs = Array.isArray(shown.state?.refs)
                ? Refs.syncStyle(shown.state.refs, curStyle.refs)
                : Refs.collect(curStyle.refs, Prefs.get().characters.filter(c => (me.state.chars || []).some(sc => sc.id === c.id)));
            if (shown.model && Models.ALL[shown.model]) me.model = shown.model;
            if (shown.gen) me.gen = { ...me.gen, ...shown.gen, seed: '' };
            paintHeaderRight();
            draw();
        } else {
            draw();
            analyze();
        }
    }

    // ── 동작 ───────────────────────────────────────────
    async function analyze(opts = {}) {
        const me = s;
        if (!me || busy()) return;
        me.controller = new AbortController();
        Object.assign(me, { phase: 'analyzing', phaseText: opts.request ? '요청을 반영해 다시 고르는 중' : '어떤 순간을 그릴지 고르는 중', error: '' });
        draw();
        try {
            const before = me.state;
            const next = await Engine.analyze(me.markdown, opts, me.controller.signal);
            if (s !== me) return;
            if (before && me.styleEdited) {
                next.style = before.style;   // 손본 스타일은 재분석해도 남긴다
                next.refs = Refs.syncStyle(next.refs, (before.refs || []).filter(r => r.source === 'style'));
            }
            if (before?.refs?.length) {
                const sceneOnly = before.refs.filter(r => r.source === 'scene');
                if (sceneOnly.length) next.refs = [...(next.refs || []), ...sceneOnly];
            }
            Object.assign(me, { state: next, request: '', dirty: true, restored: false });
        } catch (err) {
            if (s !== me) return;
            if (err?.name !== 'AbortError') { me.error = err.message; Engine.report(err, '장면을 분석하지 못했어요'); }
            if (!me.state) me.state = Plan.toState({ insertAfterParagraph: 0 }, Prefs.cast(me.roomId), Prefs.styleFor());
        } finally {
            if (s === me) { Object.assign(me, { phase: 'idle', controller: null }); draw(); }
        }
    }

    async function refine(andGenerate = false) {
        const me = s;
        if (!me || busy()) return;
        const request = me.request.trim();
        if (!request) {
            Kit.toast({ title: '원하는 수정 내용을 적어 줘', body: '예: 슬픈 눈물이 흐르게, 더 가까이 클로즈업, 조명 어둡게' });
            me.win.el.querySelector('[data-request]')?.focus();
            return;
        }
        if (!me.state) { analyze({ request }); return; }
        if (andGenerate) Disk.warm();
        me.controller = new AbortController();
        Object.assign(me, { phase: 'analyzing', phaseText: '요청대로 프롬프트 조정하는 중', error: '' });
        draw();
        let ok = false;
        try {
            const next = await Engine.refine(me.state, request, me.controller.signal);
            if (s !== me) return;
            Object.assign(me, { state: next, request: '', dirty: true, restored: false });
            ok = true;
        } catch (err) {
            if (s !== me) return;
            if (err?.name !== 'AbortError') { me.error = err.message; Engine.report(err, '프롬프트 수정 실패'); }
        } finally {
            if (s === me) { Object.assign(me, { phase: 'idle', controller: null }); draw(); }
        }
        if (ok && s === me) {
            if (andGenerate) generate();
            else Kit.toast({ title: '요청대로 프롬프트를 고쳤어요', kind: 'ok', body: '확인하고 「생성」을 눌러 주세요.' });
        }
    }

    function reanalyze() {
        const request = s.request.trim();
        if (request && s.state) { refine(false); return; }
        analyze();
    }

    async function generate() {
        const me = s;
        if (!me || busy() || !me.state) return;
        const assembled = Compose.build(me.state, me.model, me.gen);
        if (!assembled.base && !assembled.chars.length) { Engine.report(new Error('프롬프트가 비어 있어요.')); return; }
        if (Engine.running.has(me.messageKey)) { Kit.toast({ title: '이 답변은 이미 생성 중이에요' }); return; }
        Disk.warm();
        me.controller = Engine.begin(me.messageKey);
        Object.assign(me, { phase: 'generating', phaseText: 'NovelAI가 그리는 중', error: '' });
        draw();
        try {
            const { rec, seed } = await Engine.generate({
                roomId: me.roomId, messageKey: me.messageKey, markdown: me.markdown,
                state: me.state, model: me.model, gen: { ...me.gen }, signal: me.controller.signal
            });
            drafts.delete(me.messageKey);
            refreshAnlas(false);
            if (s !== me) { Kit.toast({ title: '삽화 완성', kind: 'ok', body: me.state.title || '채팅에 넣었어요.' }); return; }
            if (me.seedLocked && !me.gen.seed) me.gen.seed = String(seed);
            Object.assign(me, { rec, view: rec.index, dirty: false, restored: false });
        } catch (err) {
            if (s === me && err?.name !== 'AbortError') me.error = err.message;
            Engine.report(err, '생성 실패');
        } finally {
            Engine.running.delete(me.messageKey);
            if (s === me) { Object.assign(me, { phase: 'idle', controller: null }); draw(); }
        }
    }

    // ── 그리기 ─────────────────────────────────────────
    function subtitleText() {
        if (!s) return '';
        const st = s.state;
        const parts = [];
        if (s.paragraphs.length) parts.push(`문단 ${(st?.paragraph ?? 0) + 1} 뒤`);
        parts.push(Nai.formatGen(s.gen, s.model, { includeModel: true, includeSize: true, short: true }));
        return parts.join(' · ');
    }

    function draw() {
        if (!s) return;
        const st = s.state;
        s.win.title(st?.title || '삽화 스튜디오', subtitleText());
        const keepScroll = s.win.body.querySelector('.panel-scroll')?.scrollTop || 0;
        s.win.body.innerHTML = `${stageHtml()}<div class="splitter" data-splitter title="드래그해 좌우 폭 조절 (더블클릭: 기본 폭)"></div><div class="panel">${st ? `${naiBarHtml()}<div class="panel-scroll scroll">${panelHtml()}</div>${footHtml()}` : '<div class="panel-scroll"></div>'}</div>`;
        const scroller = s.win.body.querySelector('.panel-scroll');
        if (scroller) scroller.scrollTop = keepScroll;
        loadImages();
        s.win.body.querySelectorAll('textarea').forEach(grow);
        update();
    }

    function grow(ta) {
        ta.style.height = 'auto';
        ta.style.height = `${Math.min(260, ta.scrollHeight + 2)}px`;
    }

    async function loadImages() {
        for (const img of s.win.body.querySelectorAll('img[data-img]')) {
            const url = await Engine.imageUrl(img.dataset.img);
            if (url) img.src = url;
        }
    }

    function stageHtml() {
        const shots = s.rec?.history || [];
        const shot = shots[s.view];
        const overlay = busy() ? `<div class="busy"><div class="busy-card">${Kit.spinner()}<b>${esc(s.phaseText)}</b><button class="button" data-do="cancel">취소</button></div></div>` : '';
        const picture = shot
            ? `<img data-img="${esc(shot.imageId)}" alt="">`
            : `<div class="empty-state">${icon.photo}<b>${s.state ? '아직 그림이 없어요' : '장면을 읽는 중'}</b><span>${s.state ? '상단 NAI 옵션과 칸별 프롬프트를 확인하고 「생성」을 눌러 주세요.' : ''}</span></div>`;
        const shotLocked = shot && s.seedLocked && String(s.gen.seed) === String(shot.seed);
        const meta = shot ? `
          <div class="stage-meta">
            <span class="meta-spec" title="${esc(Nai.formatGen(shot.gen, shot.model))}">${esc(Nai.formatGen(shot.gen, shot.model, { short: false }))}</span>
            <span class="meta-seed">seed ${esc(shot.seed)}</span>
            <button type="button" class="button is-ghost is-mini" data-do="lock-shot-seed" title="이 그림의 시드를 고정해 태그만 바꿔 다시 그리기">${shotLocked ? icon.lock : icon.dice}${shotLocked ? '고정됨' : '시드 고정'}</button>
          </div>` : '';
        const strip = shots.length ? `
          <div class="strip scroll">
            ${shots.map((x, i) => `<button class="thumb${i === s.view ? ' is-on' : ''}" data-thumb="${i}" title="${esc(`${i + 1}번째 · ${Nai.formatGen(x.gen, x.model, { short: true })} · seed ${x.seed}`)}"><img data-img="${esc(x.imageId)}" alt="">${i === s.rec.index ? `<span class="pin" title="채팅에 보이는 그림">${icon.pin}</span>` : ''}</button>`).join('')}
            <div class="strip-tools">
              <button class="iconbutton" data-do="show-in-chat" title="이 그림을 채팅에 표시"${s.view === s.rec.index ? ' disabled' : ''}>${icon.check}</button>
              <button class="iconbutton" data-do="shot-to-ref" title="이 그림을 레퍼런스로 추가">${icon.ref}</button>
              <button class="iconbutton" data-do="load-prompt" title="이 그림의 프롬프트와 NAI 생성 옵션 불러오기">${icon.text}</button>
              <button class="iconbutton" data-do="reuse-seed" title="이 그림의 시드 고정해서 쓰기">${icon.dice}</button>
              <button class="iconbutton" data-do="delete-view" title="이 그림 삭제">${icon.bin}</button>
            </div>
          </div>` : '';
        return `<div class="stage"><div class="canvas">${picture}${overlay}</div>${meta}${strip}</div>`;
    }

    const sub = (label, note = '') => `<span class="sublabel">${label}${note ? ` <span class="dim">${note}</span>` : ''}</span>`;
    const area = (bind, value, { mono = true, short = false, placeholder = '' } = {}) =>
        `<textarea class="textarea${mono ? ' is-mono' : ''}${short ? ' is-short' : ''}" data-bind="${bind}" spellcheck="false" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`;

    const SAMPLERS = [
        ['k_euler_ancestral', 'Euler Ancestral'], ['k_euler', 'Euler'],
        ['k_dpmpp_2s_ancestral', 'DPM++ 2S A'], ['k_dpmpp_2m_sde', 'DPM++ 2M SDE'],
        ['k_dpmpp_2m', 'DPM++ 2M'], ['k_dpmpp_sde', 'DPM++ SDE']
    ];
    const NOISES = [['karras', 'Karras'], ['exponential', 'Exponential'], ['polyexponential', 'Polyexp']];

    // 상단 고정 NAI 파라미터 바 — 스크롤 없이 언제나 보임
    function naiBarHtml() {
        const g = s.gen;
        const isV5 = v5();
        const cfg = isV5 ? g.scaleV5 : g.scaleV45;
        const rescale = isV5 ? g.rescaleV5 : g.rescaleV45;
        const ucChoices = [[2, 'UC 없음'], ...Object.keys(Nai.ucTable(s.model)).map(k => [k, `${Nai.UC_NAMES[k]} UC`])];
        const qControl = isV5
            ? `<select class="dropdown is-compact" data-gen="qualityV5" title="V5 퀄리티 태그 프리셋">${Kit.options([['standard', 'Q: Standard'], ['light', 'Q: Light'], ['none', 'Q: 없음']], g.qualityV5)}</select>`
            : `<button type="button" class="chip-toggle${g.qualityV45 !== false ? ' is-on' : ''}" data-do="toggle-qv45" title="V4.5 서버 퀄리티 태그 자동 추가">Q: ${g.qualityV45 !== false ? 'ON' : 'OFF'}</button>`;
        const stepOver = Number(g.steps) > 28;
        return `
          <div class="nai-bar">
            <div class="nai-row">
              <label class="nai-field" title="샘플링 스텝 (1~50 · 28 초과 시 Opus도 Anlas 차감)"><span>Steps${stepOver ? ' ⚠' : ''}</span>
                <input class="input is-num is-mono${stepOver ? ' is-warn' : ''}" type="number" min="1" max="50" step="1" data-gen="steps" data-num value="${esc(g.steps)}"></label>
              <label class="nai-field" title="Prompt Guidance / CFG Scale (0~10)"><span>Guidance</span>
                <input class="input is-num is-mono" type="number" min="0" max="10" step="0.1" data-gen="${isV5 ? 'scaleV5' : 'scaleV45'}" data-num value="${esc(cfg)}"></label>
              <label class="nai-field" title="Prompt Guidance Rescale (0~1)"><span>Rescale</span>
                <input class="input is-num is-mono" type="number" min="0" max="1" step="0.01" data-gen="${isV5 ? 'rescaleV5' : 'rescaleV45'}" data-num value="${esc(rescale)}"></label>
              <label class="nai-field is-grow" title="샘플러"><span>샘플러</span>
                <select class="dropdown is-compact" data-gen="sampler">${Kit.options(SAMPLERS, g.sampler)}</select></label>
            </div>
            <div class="nai-row is-sub">
              <select class="dropdown is-compact" data-gen="noise" style="flex:1" title="노이즈 스케줄">${Kit.options(NOISES, g.noise)}</select>
              <div style="flex:1;display:flex">${qControl}</div>
              <select class="dropdown is-compact" data-uc style="flex:1.15" title="네거티브 UC 프리셋">${Kit.options(ucChoices, Nai.ucPick(s.model, g.ucPreset))}</select>
              <button type="button" class="chip-toggle${g.useCoords ? ' is-on' : ''}" data-do="toggle-coords" title="2명 이상일 때 좌·중·우 위치 좌표 전송">좌표 ${g.useCoords ? 'ON' : 'OFF'}</button>
            </div>
            <div class="nai-dirty hide" data-gen-dirty></div>
          </div>`;
    }

    function activeStyleName(st) {
        if (s.styleEdited) return '직접 수정됨';
        const p = Prefs.get();
        const sid = Site.storyPeek().id;
        const pid = sid ? p.storyStyle?.[sid] : '';
        if (pid) {
            const found = p.presets.find(x => x.id === pid);
            if (found && (found.pos || '') === (st.style.pos || '')) return found.name;
        }
        const matched = p.presets.find(x => x.pos && x.pos === st.style.pos);
        if (matched) return matched.name;
        return st.style.pos?.trim() ? '기본 스타일' : '비어 있음';
    }

    function panelHtml() {
        const st = s.state;
        const m = Models.get(s.model);
        const p = Prefs.get();
        const r = s.roomId ? (p.rooms?.[s.roomId] || {}) : {};
        const curCam = r.camera && r.camera !== 'default' ? r.camera : (p.scene.camera || 'pov');
        const curPeople = r.people && r.people !== 'default' ? String(r.people) : String(p.scene.people || 'auto');
        const isV5 = v5();
        const paraChoices = s.paragraphs.map(x => [x.index, `문단 ${x.index + 1} · ${x.text.slice(0, 34)}${x.text.length > 34 ? '…' : ''}`]);
        const styleOpen = s.showStyle || !st.style.pos.trim();
        return `
        <div class="caption"><span>장면 · AI 수정</span><span class="fill"></span><button class="button is-ghost is-mini" data-do="reanalyze-fresh" title="채팅 답변을 처음부터 새로 분석">${icon.again}처음부터 다시</button></div>
        <div class="card">
          <div class="cell"><span class="cell-label"><b>넣을 위치</b></span><select class="dropdown" data-para style="max-width:240px">${Kit.options(paraChoices, st.paragraph)}</select></div>
          <div class="cell"><span class="cell-label"><b>카메라</b></span>${Kit.seg('camera', [['observer', '3인칭'], ['pov', 'POV'], ['free', '자유']], curCam, 'is-small')}</div>
          <div class="cell"><span class="cell-label"><b>그릴 인원</b></span>${Kit.seg('people', [['auto', '자동'], ['1', '1명'], ['2', '2명'], ['3', '3명']], curPeople, 'is-small')}</div>
          ${st.moment ? `<div class="cell"><span class="cell-label dim">${esc(st.moment)}</span></div>` : ''}
          <div class="cell is-col">
            <input class="input" data-request placeholder="AI에게 수정 부탁 · 예: 슬픈 눈물이 흐르게, 더 가까이, 어두운 조명…" value="${esc(s.request)}">
            <div class="line" style="flex-wrap:wrap">
              <span class="dim small fill">현재 인물·구도 유지하고 원하는 부분만 조정 (Enter)</span>
              <button class="button" data-do="refine">${icon.magic}AI 수정</button>
              <button class="button is-primary" data-do="refine-go">${icon.bolt}수정 후 생성</button>
            </div>
          </div>
        </div>

        <div class="caption"><span>베이스 프롬프트</span><span class="layer-hint">${icon.stack}base_caption</span><span class="fill"></span><span class="tag" data-tok="base"></span></div>
        <div class="card">
          <div class="block">
            <div class="block-head">
              <span class="swatch k-style"></span>
              <span class="block-name">스타일</span>
              <span class="tag is-blue" data-style-name>${esc(activeStyleName(st))}</span>
              <span class="tag" data-tok="style"></span>
              <span class="fill"></span>
              <button class="button is-ghost is-mini" data-do="preset">프리셋</button>
              ${styleOpen ? '<button class="button is-ghost is-mini" data-do="save-style" title="모든 장면에 쓰는 기본 스타일로 저장">기본값 저장</button>' : ''}
              ${st.style.pos.trim() ? `<button class="button is-ghost is-mini" data-do="toggle-style">${styleOpen ? '접기' : '편집'}</button>` : ''}
            </div>
            ${styleOpen
                ? area('style.pos', st.style.pos, { placeholder: 'artist:이름, 화풍 태그…  (캐릭터 칸에 넣은 작가 태그도 여기로 올라와요)' })
                : `<div class="style-preview is-mono" data-do="toggle-style" title="클릭해 스타일 태그 펼치기">${esc(st.style.pos)}</div>`}
          </div>
          <div class="block">
            <div class="block-head"><span class="swatch k-scene"></span><span class="block-name">장면</span><span class="dim small">인원수 · 구도 · 배경 · 조명 — AI</span><span class="fill"></span><span class="tag" data-tok="scene"></span></div>
            <div class="line"><span class="sublabel" style="width:44px">인원수</span><input class="input is-mono" data-bind="scene.count" placeholder="자동: ${esc(Compose.autoCount(st, s.model) || '없음')}" value="${esc(st.scene.count)}"></div>
            ${area('scene.tags', st.scene.tags, { placeholder: 'cowboy shot, indoors, bedroom, night, lamplight…' })}
            ${isV5 ? `${sub('장면 문장', 'V5 자연어')}${area('scene.caption', st.scene.caption, { mono: false, short: true, placeholder: 'Soft light falls from the window on the left…' })}` : ''}
          </div>
        </div>

        ${refsHtml(st)}

        <div class="caption"><span>캐릭터 프롬프트</span><span class="layer-hint">${icon.person}char_captions · 인물마다</span><span class="fill"></span><span class="tag" data-tok="chars"></span></div>
        <div class="card">
          ${st.chars.length ? st.chars.map(charHtml).join('') : '<div class="cell"><span class="cell-label dim">이 장면에는 인물 칸이 없어요. 배경만 그리거나 아래에서 추가하세요.</span></div>'}
          <div class="cell is-foot"><button class="button is-ghost is-mini" data-do="add-char" style="margin-left:-6px">${icon.add}인물 추가</button><span class="fill"></span><span class="dim small">${m.label} 최대 ${m.maxChars}명</span></div>
        </div>

        <details class="more" data-more="neg"${s.showMore ? ' open' : ''}><summary class="caption">${icon.chevron}<span>네거티브 · UC</span><span class="fill"></span><span class="tag" data-tok="neg"></span></summary>
          <div class="card"><div class="block">
            <div class="line"><span class="sublabel fill">기본 네거티브 <span class="dim">스타일과 같이 저장 · UC 프리셋은 상단 바에서 변경</span></span></div>
            ${area('style.neg', st.style.neg, { short: true, placeholder: 'lowres, bad anatomy…' })}
            ${sub('이 장면만 추가 네거티브')}
            ${area('neg', st.neg, { short: true })}
          </div></div>
        </details>

        <div class="hints" data-hints></div>
        <details class="payload"><summary>${icon.chevron}실제로 보내는 내용 (NAI 요청 전문)</summary><pre data-payload></pre></details>`;
    }

    function refsHtml(st) {
        const list = Refs.list(st.refs);
        const modes = Refs.modesFor(s.model);
        const shot = shotInView();
        const items = list.length
            ? `<div class="ref-list">${list.map((r, i) => {
                const muted = Refs.isMutedByChar(r, st);
                const off = r.enabled === false || muted;
                const badge = r.source === 'style'
                    ? '<span class="tag is-blue">화풍</span>'
                    : r.source === 'char'
                        ? '<span class="tag is-blue">인물</span>'
                        : '<span class="tag">이 장면</span>';
                return `
                <div class="ref-item${off ? ' is-off' : ''}">
                  <div class="ref-thumb" data-do="ref-zoom" data-i="${i}" title="클릭해 크게 보기">
                    ${r.thumb ? `<img src="${esc(r.thumb)}" alt="">` : ''}
                  </div>
                  <div class="ref-body">
                    <div class="ref-top">
                      ${badge}
                      <span class="ref-name" title="${esc(r.name)}">${esc(r.name || '레퍼런스')}</span>
                      ${muted ? '<span class="tag">인물 꺼짐</span>' : ''}
                      ${r.source === 'scene' ? `<button type="button" class="button is-ghost is-mini" data-do="ref-promote" data-i="${i}" title="기본 화풍이나 캐릭터 고정 레퍼런스로 저장">저장…</button>` : ''}
                      ${Kit.toggle(`sref${i}`, r.enabled !== false)}
                      <button type="button" class="iconbutton is-small" data-do="ref-del" data-i="${i}" title="이 장면에서 빼기">${icon.close}</button>
                    </div>
                    <div class="ref-controls">
                      <select class="dropdown is-compact" data-sref-mode="${i}" title="레퍼런스 적용 범위">${Kit.options(modes, r.mode)}</select>
                      <label class="ref-slider" title="강도 (Strength 0.05 ~ 1.00)"><span>강도</span>
                        <input type="range" min="0.05" max="1" step="0.05" data-sref-num="${i}:strength" value="${esc(r.strength)}"><b>${Number(r.strength ?? 1).toFixed(2)}</b></label>
                      <label class="ref-slider" title="충실도 (Fidelity 0.00 ~ 1.00)"><span>충실도</span>
                        <input type="range" min="0" max="1" step="0.05" data-sref-num="${i}:fidelity" value="${esc(r.fidelity)}"><b>${Number(r.fidelity ?? 1).toFixed(2)}</b></label>
                    </div>
                  </div>
                </div>`;
            }).join('')}</div>`
            : `<div class="ref-empty" data-do="ref-pick">${icon.ref}<span>이미지를 끌어다 놓거나 추가해 화풍·캐릭터 레퍼런스를 넣으세요 (사용 시 5 Anlas)</span></div>`;
        return `
        <div class="caption">
          <span>레퍼런스 이미지</span>
          <span class="layer-hint">${icon.ref}Precise Reference</span>
          <span class="fill"></span>
          <span class="tag" data-tok="refs"></span>
        </div>
        <div class="card ref-drop" data-ref-drop>
          <div class="line" style="flex-wrap:wrap">
            <button type="button" class="button is-mini" data-do="ref-pick">${icon.add}이미지 추가</button>
            <button type="button" class="button is-ghost is-mini" data-do="ref-paste">${icon.paste}클립보드</button>
            ${shot ? `<button type="button" class="button is-ghost is-mini" data-do="shot-to-ref" title="왼쪽에 보이는 지금 그림을 레퍼런스로 넣기">${icon.photo}지금 그림 넣기</button>` : ''}
            <span class="fill"></span>
            <button type="button" class="button is-ghost is-mini" data-do="ref-settings" title="설정에서 캐릭터·스타일별 기본 레퍼런스 관리">기본 관리</button>
            <input type="file" accept="image/*" multiple data-ref-file class="hide">
          </div>
          ${items}
        </div>`;
    }

    function charHtml(c, i) {
        const off = c.enabled === false;
        const saved = c.source === 'saved';
        const activeCount = (s.state?.chars || []).filter(x => x && x.enabled !== false).length;
        const showPos = s.gen.useCoords || activeCount > 1;
        return `
          <div class="block${off ? ' is-off' : ''}" data-slot="${i}">
            <div class="block-head">
              <span class="swatch ${swatch(i)}"></span>
              <span class="block-name">${esc(c.name || `인물 ${i + 1}`)}</span>
              <span class="tag${saved ? ' is-blue' : ''}">${saved ? '등록' : '엑스트라'}</span>
              <span class="tag tokens" data-tok="char${i}"></span>
              <span class="fill"></span>
              ${showPos ? Kit.seg(`pos${i}`, [['left', '좌'], ['center', '중'], ['right', '우']], s.gen.useCoords ? (c.position || '') : '', 'is-small') : ''}
              ${saved
                ? `<button class="iconbutton is-small" data-do="reload-look" data-i="${i}" title="저장된 외형으로 되돌리기">${icon.undo}</button>`
                : `<button class="button is-ghost is-mini" data-do="adopt" data-i="${i}" title="다음 장면부터 같은 외형으로 그리게 캐릭터로 저장">${icon.add}등록</button>`}
              <button class="iconbutton is-small" data-do="copy-char" data-i="${i}" title="이 인물 복사">${icon.copy}</button>
              <button class="iconbutton is-small" data-do="remove-char" data-i="${i}" title="이 칸 빼기">${icon.close}</button>
              ${Kit.toggle(`char${i}`, !off)}
            </div>
            <div class="subrow">
              <span class="sublabel fill">외형 · 의상</span>
              <button class="button is-ghost is-mini" data-do="swap-char" data-i="${i}" title="등록된 캐릭터 외형·의상으로 교체 (행동·표정은 유지)">${icon.person}등록 캐릭터 불러오기</button>
            </div>
            ${area(`chars.${i}.look`, c.look, { short: true, placeholder: 'girl, black hair, school uniform…' })}
            ${sub('행동 · 표정 · 자세', 'AI')}
            ${area(`chars.${i}.action`, c.action, { short: true, placeholder: 'sitting, looking at viewer…' })}
            ${v5() ? `${sub('인물 문장', 'V5')}${area(`chars.${i}.caption`, c.caption, { mono: false, short: true })}` : ''}
            ${s.showMore || c.uc ? `${sub('캐릭터 전용 UC')}<input class="input is-mono" data-bind="chars.${i}.uc" spellcheck="false" value="${esc(c.uc)}">` : ''}
          </div>`;
    }

    function footHtml() {
        const mac = /Mac/.test(navigator.platform);
        const curSize = Nai.SIZES[s.gen.size] || Nai.SIZES.portrait;
        const shot = shotInView();
        const seedPlaceholder = shot?.seed ? `랜덤 (${shot.seed})` : '시드 (랜덤)';
        return `
          <div class="panel-foot">
            <div class="hints is-pinned" data-critical-hints></div>
            <div class="gauge" data-gauge></div>
            <div class="line">
              ${Kit.seg('size', Object.entries(Nai.SIZES).map(([k, v]) => [k, v.label]), s.gen.size)}
              <span class="size-dim is-mono" data-size-dim>${curSize.w}×${curSize.h}</span>
              <div class="seed-box">
                <input class="input is-num is-mono" data-seed placeholder="${esc(seedPlaceholder)}" title="시드 (비우면 랜덤)" value="${esc(s.gen.seed)}">
                <button type="button" class="iconbutton is-small seed-lock${s.seedLocked ? ' is-on' : ''}" data-do="toggle-seed-lock" title="${s.seedLocked ? '시드 고정 해제 (랜덤으로 돌리기)' : '시드 고정 (같은 시드로 태그만 바꿔 생성)'}">${s.seedLocked ? icon.lock : icon.unlock}</button>
              </div>
              <div class="foot-go">
                <span class="tag is-blue hide" data-foot-ref title="Precise Reference가 켜져 있어 NovelAI에서 생성당 5 Anlas가 쓰여요"></span>
                ${busy()
                ? '<button class="button is-large" data-do="cancel">취소</button>'
                : `<button class="button is-primary is-large" data-do="generate">${icon.art}생성<span class="keys">${mac ? '⌘↵' : 'Ctrl+↵'}</span></button>`}
              </div>
            </div>
          </div>`;
    }

    function setBadgeState(el, over, near) {
        if (!el) return;
        el.classList.toggle('is-danger', Boolean(over));
        el.classList.toggle('is-warn', Boolean(!over && near));
    }

    // 글자를 칠 때마다 전체를 다시 그리지 않고, 계산해서 나오는 부분만 바꾼다
    function update() {
        if (!s?.state) return;
        s.win.title(s.state.title || '삽화 스튜디오', subtitleText());
        const out = Compose.build(s.state, s.model, s.gen);
        const box = s.win.body;
        const b = out.budget;
        const put = (sel, text) => { const el = box.querySelector(sel); if (el) el.textContent = text; return el; };

        const styleNameEl = box.querySelector('[data-style-name]');
        if (styleNameEl) styleNameEl.textContent = activeStyleName(s.state);

        put('[data-tok="style"]', `${b.parts.style} 토큰`);
        put('[data-tok="scene"]', `${b.parts.scene} 토큰`);
        const baseEl = put('[data-tok="base"]', `베이스 ${b.base}${b.quality ? `+Q${b.quality}` : ''} 토큰`);
        setBadgeState(baseEl, b.base + b.quality > b.limit, false);
        const charsEl = put('[data-tok="chars"]', `합계 ${b.chars} 토큰`);
        setBadgeState(charsEl, b.over, b.near);

        const ri = out.refInfo || Refs.effective(s.state, s.model);
        const refsEl = put('[data-tok="refs"]', ri.sent.length
            ? `활성 ${ri.sent.length}/${ri.max}장 · 5 Anlas`
            : ri.all.length ? `꺼짐 (0/${ri.all.length})` : `최대 ${ri.max}장`);
        if (refsEl) {
            refsEl.classList.toggle('is-blue', ri.sent.length > 0 && !ri.dropped);
            setBadgeState(refsEl, false, ri.dropped > 0);
        }
        const footRef = box.querySelector('[data-foot-ref]');
        if (footRef) {
            footRef.classList.toggle('hide', ri.sent.length === 0);
            footRef.textContent = ri.sent.length ? `레퍼런스 ${ri.sent.length} · 5 Anlas` : '';
        }

        const ucId = Nai.ucPick(s.model, s.gen.ucPreset);
        const negEl = put('[data-tok="neg"]', `${Nai.UC_NAMES[ucId]} · ${b.neg.used} / ${b.neg.limit} 토큰`);
        setBadgeState(negEl, b.neg.over, b.neg.near);

        s.state.chars.forEach((c, i) => {
            const sent = out.chars.find(x => x.id === (c.id || `c${i}`));
            const tokText = sent ? `${sent.tokens}${sent.ucTokens ? ` · UC ${sent.ucTokens}` : ''} 토큰` : '꺼짐';
            put(`[data-tok="char${i}"]`, tokText);
        });
        const count = box.querySelector('[data-bind="scene.count"]');
        if (count && !s.state.scene.count) count.placeholder = `자동: ${Compose.autoCount(s.state, s.model) || '없음'}`;

        const curSize = Nai.SIZES[s.gen.size] || Nai.SIZES.portrait;
        put('[data-size-dim]', `${curSize.w}×${curSize.h}`);

        // 상단 NAI 바: 28스텝 초과 경고 & 세션 임시 변경 안내
        const stepInput = box.querySelector('[data-gen="steps"]');
        const stepOver = Number(s.gen.steps) > 28;
        if (stepInput) {
            stepInput.classList.toggle('is-warn', stepOver);
            const lbl = stepInput.parentElement?.querySelector('span');
            if (lbl) lbl.textContent = `Steps${stepOver ? ' ⚠' : ''}`;
        }
        const dirtyBox = box.querySelector('[data-gen-dirty]');
        if (dirtyBox) {
            const dirty = isGenDirty();
            if (!dirty && !stepOver) {
                dirtyBox.classList.add('hide');
                dirtyBox.innerHTML = '';
            } else {
                dirtyBox.classList.remove('hide');
                const msg = [
                    stepOver ? '<b class="warn-text">28스텝 초과(Opus도 Anlas 차감)</b>' : '',
                    dirty ? '<span class="dim">옵션이 이 창에서만 변경됨</span>' : ''
                ].filter(Boolean).join(' · ');
                dirtyBox.innerHTML = `<span class="fill">${msg}</span>${dirty ? '<button type="button" class="button is-ghost is-mini" data-do="reset-gen">원래대로</button><button type="button" class="button is-mini" data-do="save-gen">기본값 저장</button>' : ''}`;
            }
        }

        // 하단 긍정 + 네거티브 2줄 토큰 게이지
        const gauge = box.querySelector('[data-gauge]');
        if (gauge) {
            const parts = [['k-style', '스타일', b.parts.style], ['k-scene', '장면', b.parts.scene]];
            if (b.quality) parts.push(['k-quality', '퀄리티', b.quality]);
            for (const c of out.chars) {
                const at = s.state.chars.findIndex((x, j) => (x.id || `c${j}`) === c.id);
                parts.push([swatch(at >= 0 ? at : 0), c.name, c.tokens]);
            }
            const posState = b.over ? ' is-over' : b.near ? ' is-near' : '';
            const negState = b.neg.over ? ' is-over' : b.neg.near ? ' is-near' : '';
            const negDetail = `UC 프리셋+기본 ${b.neg.fullBase}${b.neg.chars ? ` · 캐릭 ${b.neg.chars}` : ''}`;
            gauge.innerHTML = `
              <div class="gauge-bar">${parts.filter(([, , n]) => n > 0).map(([k, , n]) => `<i class="${k}" style="width:${Math.min(100, (n / b.limit) * 100)}%"></i>`).join('')}</div>
              <div class="gauge-legend">${parts.filter(([, , n]) => n > 0).map(([k, name, n]) => `<span class="part ${k}">${esc(name)} ${n}</span>`).join('')}
                <span class="gauge-total${posState}">긍정 ${b.used} / ${b.limit}${b.over ? ' (초과!)' : ''}</span></div>
              <div class="gauge-neg-row${negState}" title="${esc(negDetail)}">
                <span class="dim small">네거티브(${esc(Nai.UC_NAMES[ucId])})</span>
                <div class="gauge-bar is-neg"><i style="width:${Math.min(100, (b.neg.used / b.neg.limit) * 100)}%"></i></div>
                <span class="small gauge-total${negState}">UC ${b.neg.used} / ${b.neg.limit}${b.neg.over ? ' (초과!)' : ''}</span>
              </div>`;
        }

        // 경고는 하단 고정(criticalHints), 단순 참고 안내는 스크롤 안(infoHints)으로 분리
        const allNotes = [...out.notes];
        if (s.error) allNotes.unshift({ level: 'error', critical: true, text: s.error });
        if (s.restored) allNotes.unshift({ level: 'info', critical: true, text: '창을 닫기 전에 고치던 내용을 불러왔어요.', act: ['discard-draft', '버리고 처음부터'] });
        const criticalList = allNotes.filter(n => n.critical || n.level === 'error' || n.level === 'warn');
        const infoList = allNotes.filter(n => !criticalList.includes(n));
        const renderHints = list => list.map(n => `<div class="hint is-${n.level}">${n.level === 'info' ? icon.info : icon.warn}<span class="fill">${esc(n.text)}</span>${n.act ? `<button class="button is-mini" data-do="${n.act[0]}">${esc(n.act[1])}</button>` : ''}</div>`).join('');
        const critBox = box.querySelector('[data-critical-hints]');
        if (critBox) critBox.innerHTML = renderHints(criticalList);
        const infoBox = box.querySelector('[data-hints]');
        if (infoBox) infoBox.innerHTML = renderHints(infoList);

        const pre = box.querySelector('[data-payload]');
        if (pre) {
            const quality = v5() ? Nai.V5_QUALITY[s.gen.qualityV5] : s.gen.qualityV45 !== false ? '(서버가 very aesthetic, masterpiece, no text 추가)' : '';
            const specLine = Nai.formatGen(s.gen, s.model, { short: false });
            const refSummary = out.refs?.length
                ? [`<span class="key">director_reference</span> <span class="dim">(${out.refs.length}장 · 5 Anlas)</span>\n${out.refs.map((r, i) => `[${i}] ${esc(r.name)} · mode=${esc(r.mode)} · strength=${r.strength} · fidelity=${r.fidelity} (secondary=${Math.round((1 - r.fidelity) * 100) / 100})`).join('\n')}`]
                : [];
            pre.innerHTML = [
                `<span class="key">NAI 요청 옵션</span>\n${esc(specLine)} · 좌표 전송 ${Boolean(s.gen.useCoords) && out.chars.length > 1 ? 'ON' : 'OFF'} · 레퍼런스 ${out.refs?.length || 0}장 · 시드 ${esc(s.gen.seed || '랜덤')}`,
                `<span class="key">base_caption</span> <span class="dim">(${b.base}${b.quality ? ` + 퀄리티 ${b.quality}` : ''} 토큰)</span>\n${esc(out.base)}${quality ? `\n<span class="dim">+ ${esc(quality)}</span>` : ''}`,
                ...out.chars.map((c, i) => `<span class="key">char_captions[${i}] · ${esc(c.name)}</span> <span class="dim">(${c.center.x}, ${c.center.y}) · ${c.tokens} 토큰</span>\n${esc(c.prompt)}${c.uc ? `\n<span class="dim">UC (${c.ucTokens} 토큰): ${esc(c.uc)}</span>` : ''}`),
                ...refSummary,
                `<span class="key">negative_prompt</span> <span class="dim">(${b.neg.fullBase} 토큰 · ${esc(Nai.UC_NAMES[ucId])} UC 포함)</span>\n${esc(Nai.negative(out.baseNeg, s.model, s.gen.ucPreset))}`
            ].join('\n\n');
        }
    }

    // ── 입력 ───────────────────────────────────────────
    function assign(target, path, value) {
        const keys = path.split('.');
        const last = keys.pop();
        keys.reduce((o, k) => o[k], target)[last] = value;
    }

    function wire(el) {
        el.addEventListener('input', ev => {
            if (!s) return;
            const t = ev.target;
            if (t.dataset.bind) {
                assign(s.state, t.dataset.bind, t.value);
                s.dirty = true;
                if (t.dataset.bind.startsWith('style.')) s.styleEdited = true;
                if (t.tagName === 'TEXTAREA') grow(t);
                update();
            } else if (t.dataset.gen && 'num' in t.dataset) {
                const num = Number(t.value);
                if (Number.isFinite(num) && t.value.trim() !== '') {
                    s.gen[t.dataset.gen] = num;
                    s.dirty = true;
                    update();
                }
            } else if (t.dataset.srefNum) {
                const [idxStr, field] = t.dataset.srefNum.split(':');
                const val = Number(t.value);
                const item = s.state?.refs?.[Number(idxStr)];
                if (item && Number.isFinite(val)) {
                    item[field] = val;
                    s.dirty = true;
                    const bEl = t.parentElement?.querySelector('b');
                    if (bEl) bEl.textContent = val.toFixed(2);
                    update();
                }
            } else if ('request' in t.dataset) {
                s.request = t.value;
            } else if ('seed' in t.dataset) {
                s.gen.seed = t.value.replace(/\D/g, '');
                if (s.gen.seed && !s.seedLocked) {
                    s.seedLocked = true;
                    const lockBtn = s.win.body.querySelector('.seed-lock');
                    if (lockBtn) { lockBtn.classList.add('is-on'); lockBtn.innerHTML = icon.lock; }
                }
                update();
            }
        });
        el.addEventListener('change', ev => {
            if (!s) return;
            const t = ev.target;
            if ('model' in t.dataset) {
                s.model = t.value;
                s.dirty = true;
                draw();
            } else if ('para' in t.dataset) {
                s.state.paragraph = Number(t.value);
                draw();
            } else if ('uc' in t.dataset) {
                s.gen.ucPreset = Number(t.value);
                s.dirty = true;
                update();
            } else if (t.dataset.gen) {
                const key = t.dataset.gen;
                const val = 'num' in t.dataset ? Number(t.value) : t.value;
                s.gen[key] = val;
                s.dirty = true;
                update();
            } else if (t.dataset.sw?.startsWith('char')) {
                s.state.chars[Number(t.dataset.sw.slice(4))].enabled = t.checked;
                s.dirty = true;
                draw();
            } else if (t.dataset.sw?.startsWith('sref')) {
                const item = s.state?.refs?.[Number(t.dataset.sw.slice(4))];
                if (item) { item.enabled = t.checked; s.dirty = true; draw(); }
            } else if ('srefMode' in t.dataset) {
                const item = s.state?.refs?.[Number(t.dataset.srefMode)];
                if (item) { item.mode = t.value; s.dirty = true; update(); }
            } else if ('refFile' in t.dataset) {
                const files = Array.from(t.files || []).filter(Refs.isImageFile);
                t.value = '';
                if (files.length) addStudioRefs(files);
            }
        });
        el.addEventListener('pointerdown', ev => {
            const split = ev.target.closest?.('[data-splitter]');
            if (!split || !s || ev.button !== 0 || innerWidth <= 760) return;
            ev.preventDefault();
            try { split.setPointerCapture(ev.pointerId); } catch (_) { /* 무시 */ }
            split.classList.add('is-dragging');
            let lastW = 0;
            const move = e => {
                if (!s?.win) return;
                const r = s.win.el.getBoundingClientRect();
                const maxW = Math.max(380, r.width - 250);
                lastW = Math.round(Math.min(maxW, Math.max(360, r.right - e.clientX)));
                s.win.el.style.setProperty('--panel-w', `${lastW}px`);
            };
            const up = () => {
                split.classList.remove('is-dragging');
                removeEventListener('pointermove', move);
                removeEventListener('pointerup', up);
                removeEventListener('pointercancel', up);
                if (lastW) savePanelW(lastW);
            };
            addEventListener('pointermove', move);
            addEventListener('pointerup', up);
            addEventListener('pointercancel', up);
        });
        el.addEventListener('dblclick', ev => {
            if (!ev.target.closest?.('[data-splitter]') || !s?.win) return;
            s.win.el.style.setProperty('--panel-w', `${DEFAULT_PANEL_W}px`);
            savePanelW(0);
        });
        el.addEventListener('dragover', ev => {
            const drop = ev.target.closest?.('[data-ref-drop]');
            if (!drop) return;
            ev.preventDefault();
            drop.classList.add('is-dragover');
        });
        el.addEventListener('dragleave', ev => {
            const drop = ev.target.closest?.('[data-ref-drop]');
            if (drop && !drop.contains(ev.relatedTarget)) drop.classList.remove('is-dragover');
        });
        el.addEventListener('drop', ev => {
            const drop = ev.target.closest?.('[data-ref-drop]');
            if (!drop) return;
            ev.preventDefault();
            drop.classList.remove('is-dragover');
            const files = Array.from(ev.dataTransfer?.files || []).filter(Refs.isImageFile);
            if (files.length) addStudioRefs(files);
        });
        el.addEventListener('paste', ev => {
            if (!s?.state) return;
            const files = Array.from(ev.clipboardData?.files || []).filter(Refs.isImageFile);
            if (!files.length) return;
            ev.preventDefault();
            addStudioRefs(files);
        });
        el.addEventListener('toggle', ev => {
            if (!s || !ev.target.matches?.('details.more')) return;
            if (s.showMore !== ev.target.open) { s.showMore = ev.target.open; draw(); }
        }, true);
        el.addEventListener('keydown', ev => {
            if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') { ev.preventDefault(); generate(); }
            else if (ev.key === 'Enter' && ev.target.dataset && 'request' in ev.target.dataset) { ev.preventDefault(); reanalyze(); }
        });
        el.addEventListener('click', ev => {
            if (!s) return;
            const seg = ev.target.closest('.segmented button');
            if (seg) { pickSegment(seg.parentElement.dataset.seg, seg.dataset.v); return; }
            const thumb = ev.target.closest('[data-thumb]');
            if (thumb) { s.view = Number(thumb.dataset.thumb); draw(); return; }
            const big = ev.target.closest('.canvas img');
            if (big) { Kit.lightbox(big.src); return; }
            const btn = ev.target.closest('[data-do]');
            if (btn && !btn.closest('.traffic')) actions[btn.dataset.do]?.(btn);
        });
    }

    function pickSegment(name, v) {
        if (name === 'size') {
            s.gen.size = v;
            s.dirty = true;
        } else if (name === 'camera') {
            Prefs.edit(d => {
                if (s.roomId) Prefs.room(d, s.roomId).camera = v;
                else d.scene.camera = v;
            });
            if (s.state) {
                if (v === 'free') Plan.stripCamera(s.state);
                else Plan.applyCamera(s.state, v);
                s.dirty = true;
            }
        } else if (name === 'people') {
            Prefs.edit(d => {
                if (s.roomId) Prefs.room(d, s.roomId).people = v;
                else d.scene.people = v;
            });
        } else if (name.startsWith('pos')) {
            const c = s.state.chars[Number(name.slice(3))];
            if (!s.gen.useCoords) {
                s.gen.useCoords = true;
                c.position = v;
            } else {
                c.position = c.position === v ? null : v;
            }
            s.dirty = true;
        }
        draw();
    }

    async function addStudioRefs(blobs, opts = {}) {
        if (!s?.state) return;
        const arr = Array.from(blobs || []).filter(Boolean);
        if (!arr.length) return;
        const max = Refs.maxFor(s.model);
        const cur = Refs.list(s.state.refs);
        if (cur.length >= max) {
            Kit.toast({ title: `${Models.get(s.model).label}에서는 레퍼런스를 최대 ${max}장까지 넣을 수 있어요`, kind: 'err' });
            return;
        }
        try {
            const added = [];
            for (const b of arr.slice(0, max - cur.length)) {
                added.push(await Refs.ingest(b, {
                    name: opts.name || b.name || '장면 레퍼런스',
                    mode: opts.mode || 'character&style',
                    source: 'scene'
                }));
            }
            if (!s?.state || !added.length) return;
            s.state.refs = [...cur, ...added];
            s.dirty = true;
            draw();
            Kit.toast({ title: `레퍼런스 ${added.length}장 추가했어요`, kind: 'ok', body: '강도·충실도를 조절하거나 「저장…」으로 캐릭터·화풍 기본값으로 등록할 수 있어요.' });
        } catch (err) {
            Engine.report(err, '레퍼런스 추가 실패');
        }
    }

    const shotInView = () => s.rec?.history?.[s.view];

    const actions = {
        settings: () => Settings.open(),
        gallery: () => Gallery.open(),
        'refresh-anlas': () => refreshAnlas(true),
        cancel: () => s.controller?.abort(),
        generate: () => generate(),
        refine: () => refine(false),
        'refine-go': () => refine(true),
        reanalyze: () => reanalyze(),
        'reanalyze-fresh': () => analyze(),
        'toggle-style': () => { s.showStyle = !s.showStyle; draw(); },
        'toggle-qv45': () => { s.gen.qualityV45 = s.gen.qualityV45 === false; s.dirty = true; draw(); },
        'toggle-coords': () => { s.gen.useCoords = !s.gen.useCoords; s.dirty = true; draw(); },
        'save-gen': () => {
            Prefs.edit(d => {
                d.model = s.model;
                for (const k of GEN_COMPARE_KEYS) d.gen[k] = s.gen[k];
            });
            update();
            Kit.toast({ title: 'NAI 생성 옵션을 기본값으로 저장했어요', kind: 'ok', body: Nai.formatGen(s.gen, s.model, { short: true }) });
        },
        'reset-gen': () => {
            const p = Prefs.get();
            s.model = p.model;
            for (const k of GEN_COMPARE_KEYS) s.gen[k] = p.gen[k];
            paintHeaderRight();
            draw();
            Kit.toast({ title: '기본 생성 옵션으로 되돌렸어요' });
        },
        'toggle-seed-lock': () => {
            if (s.seedLocked) {
                s.seedLocked = false;
                s.gen.seed = '';
            } else {
                s.seedLocked = true;
                if (!s.gen.seed) {
                    const shot = shotInView();
                    if (shot?.seed) s.gen.seed = String(shot.seed);
                }
            }
            draw();
        },
        'lock-shot-seed': () => {
            const shot = shotInView();
            if (!shot) return;
            if (s.seedLocked && String(s.gen.seed) === String(shot.seed)) {
                s.seedLocked = false;
                s.gen.seed = '';
            } else {
                s.seedLocked = true;
                s.gen.seed = String(shot.seed);
                Kit.toast({ title: `시드 ${shot.seed} 고정됨`, kind: 'ok', body: '이제 태그만 바꿔 생성해도 구도가 유지돼요.' });
            }
            draw();
        },
        'save-style': () => {
            const { pos, neg } = s.state.style;
            const styleRefs = Refs.list(s.state.refs).filter(r => r.source === 'style');
            const sid = Site.storyPeek().id;
            Prefs.edit(d => {
                d.style = { pos, neg, refs: styleRefs.length ? styleRefs : (d.style.refs || []) };
                if (sid && d.storyStyle?.[sid]) delete d.storyStyle[sid];
            });
            s.styleEdited = false;
            update();
            Kit.toast({ title: '기본 스타일로 저장했어요', kind: 'ok', body: '앞으로 모든 장면의 베이스 맨 앞에 들어가요.' });
        },
        preset: btn => {
            const p = Prefs.get();
            const saved = p.presets.length
                ? p.presets.map(x => ({ label: `${x.name} (${Tags.tokens(x.pos)}토큰${x.refs?.length ? ` · 레퍼런스 ${x.refs.length}` : ''})`, sub: x.pos.slice(0, 60), value: x }))
                : [{ label: '저장된 프리셋 없음', sub: '설정 → 스타일에서 만들 수 있어요', value: null }];
            Kit.menu(btn, [{ header: '스타일 프리셋' }, ...saved, { sep: true }, { label: '설정의 기본 스타일 불러오기', value: 'default' }, { label: '지금 스타일을 새 프리셋으로 저장…', value: 'new' }], async ({ value }) => {
                if (!value) return;
                if (value === 'new') {
                    const name = await Kit.ask(btn, { title: '새 스타일 프리셋', placeholder: '이름 · 예: 수채화 kawacy' });
                    if (!name) return;
                    const { pos, neg } = s.state.style;
                    const styleRefs = Refs.list(s.state.refs).filter(r => r.source === 'style');
                    Prefs.edit(d => { d.presets.push({ id: Prefs.newId('ps'), name: name.trim().slice(0, 40), pos, neg, refs: styleRefs }); });
                    update();
                    Kit.toast({ title: '프리셋 저장', kind: 'ok', body: name });
                    return;
                }
                if (value === 'default') {
                    const cur = Prefs.styleFor();
                    s.state.style = { pos: cur.pos, neg: cur.neg };
                    s.state.refs = Refs.syncStyle(s.state.refs, cur.refs);
                    s.styleEdited = false;
                } else {
                    s.state.style = { pos: value.pos, neg: value.neg ?? s.state.style.neg };
                    s.state.refs = Refs.syncStyle(s.state.refs, value.refs);
                    s.styleEdited = true;
                }
                s.dirty = true;
                draw();
            });
        },
        'add-char': btn => {
            const p = Prefs.get();
            const here = new Set(s.state.chars.map(c => c.id));
            const inRoom = Prefs.activeCharIds(s.roomId, p);
            const left = p.characters.filter(c => !here.has(c.id));
            const items = left.length ? [{ header: '등록 인물' }, ...left.map(c => ({ label: `${c.name} (${Tags.tokens(Tags.join([c.look, c.outfit]))}토큰${c.refs?.length ? ` · 레퍼런스 ${c.refs.length}` : ''})`, sub: inRoom.has(c.id) ? '이 방에서 사용 중' : '다른 방 인물', value: c }))] : [];
            Kit.menu(btn, [...items, { sep: true }, { label: '빈 엑스트라 칸', value: 'extra' }], ({ value }) => {
                const base = { aliases: [], action: '', caption: '', position: null, enabled: true };
                if (value === 'extra') {
                    s.state.chars.push({ ...base, id: `extra${Date.now()}`, source: 'extra', name: `엑스트라 ${s.state.chars.length + 1}`, look: '', uc: '' });
                } else if (value?.id) {
                    s.state.chars.push({ ...base, id: value.id, source: 'saved', name: value.name, aliases: value.aliases, look: Tags.join([value.look, value.outfit]), uc: value.uc });
                    s.state.refs = Refs.syncChar(s.state.refs, '', value);
                }
                s.dirty = true;
                draw();
            });
        },
        'discard-draft': () => {
            drafts.delete(s.messageKey);
            const p = Prefs.get();
            Object.assign(s, { restored: false, dirty: false, model: p.model, gen: { ...p.gen, seed: '' }, seedLocked: false });
            paintHeaderRight();
            const shown = s.rec?.history?.[s.rec.index];
            if (shown) {
                s.state = Engine.copy(shown.state);
                if (shown.model && Models.ALL[shown.model]) s.model = shown.model;
                if (shown.gen) s.gen = { ...s.gen, ...shown.gen, seed: '' };
                paintHeaderRight();
                draw();
            } else {
                s.state = null;
                draw();
                analyze();
            }
        },
        adopt: btn => {
            const c = s.state.chars[Number(btn.dataset.i)];
            if (!c.look.trim()) { Kit.toast({ title: '외형을 먼저 채워 주세요', body: '외형·의상 칸이 비어 있으면 등록해도 쓸 내용이 없어요.' }); return; }
            c.id = Engine.adopt(c);
            c.source = 'saved';
            draw();
            Kit.toast({ title: `'${c.name}'을(를) 등록했어요`, kind: 'ok', body: '이 채팅방에서 켜 뒀어요. 이름과 외형은 설정 → 캐릭터에서 다듬을 수 있어요.' });
        },
        'swap-char': btn => {
            const idx = Number(btn.dataset.i);
            const slot = s.state.chars[idx];
            if (!slot) return;
            const p = Prefs.get();
            if (!p.characters.length) {
                Kit.toast({ title: '등록된 캐릭터가 없어요', body: '설정 → 캐릭터에서 먼저 등록해 주세요.', actions: [{ label: '캐릭터 설정', primary: true, onClick: () => Settings.open('chars') }] });
                return;
            }
            const inRoom = Prefs.activeCharIds(s.roomId, p);
            const sorted = [...p.characters].sort((a, b) => Number(inRoom.has(b.id)) - Number(inRoom.has(a.id)));
            const items = [
                { header: '기존 캐릭터로 교체 (행동·표정 유지)' },
                ...sorted.map(c => {
                    const joined = Tags.join([c.look, c.outfit]);
                    return {
                        label: `${c.name || '(이름 없음)'} (${Tags.tokens(joined)}토큰)`,
                        sub: `${inRoom.has(c.id) ? '이 방 · ' : ''}${joined.slice(0, 56)}`,
                        value: c
                    };
                })
            ];
            Kit.menu(btn, items, ({ value }) => {
                if (!value) return;
                const oldId = slot.source === 'saved' ? slot.id : '';
                Object.assign(slot, {
                    id: value.id,
                    source: 'saved',
                    name: value.name,
                    aliases: [...(value.aliases || [])],
                    look: Tags.join([value.look, value.outfit]),
                    uc: value.uc || ''
                });
                s.state.refs = Refs.syncChar(s.state.refs, oldId, value);
                s.dirty = true;
                draw();
                Kit.toast({ title: `'${value.name}' 외형을 불러왔어요`, kind: 'ok' });
            });
        },
        'copy-char': async btn => {
            const c = s.state.chars[Number(btn.dataset.i)];
            if (!c) return;
            const text = Chars.format({ name: c.name, aliases: c.aliases, look: c.look, outfit: '', uc: c.uc });
            try { await navigator.clipboard.writeText(text); } catch (_) { /* 무시 */ }
            Kit.toast({ title: `'${c.name || '인물'}' 복사했어요`, kind: 'ok', body: '설정 → 캐릭터 → 붙여넣기로 바로 등록할 수 있어요.' });
        },
        'remove-char': btn => {
            const [removed] = s.state.chars.splice(Number(btn.dataset.i), 1);
            if (removed?.source === 'saved' && removed.id) s.state.refs = Refs.syncChar(s.state.refs, removed.id, null);
            s.dirty = true;
            draw();
        },
        'ref-pick': () => s.win?.body.querySelector('[data-ref-file]')?.click(),
        'ref-paste': async () => {
            try {
                const blobs = await Refs.readClipboardImages();
                if (!blobs.length) { Kit.toast({ title: '클립보드에 이미지가 없어요', body: '이미지를 복사한 뒤 다시 누르거나 파일을 끌어다 놓아 주세요.' }); return; }
                await addStudioRefs(blobs);
            } catch (e) {
                Kit.toast({ title: '클립보드 이미지를 읽지 못했어요', kind: 'err', body: String(e?.message || e) });
            }
        },
        'shot-to-ref': async () => {
            const shot = shotInView();
            if (!shot) return;
            const blob = await Vault.image(shot.imageId);
            if (!blob) { Kit.toast({ title: '그림 원본을 찾지 못했어요', kind: 'err' }); return; }
            await addStudioRefs([blob], { name: s.state?.title || `시드 ${shot.seed}`, mode: 'character&style' });
        },
        'ref-del': btn => {
            const idx = Number(btn.dataset.i);
            s.state.refs = Refs.list(s.state.refs).filter((_, j) => j !== idx);
            s.dirty = true;
            draw();
        },
        'ref-zoom': async btn => {
            const r = s.state?.refs?.[Number(btn.dataset.i)];
            if (!r) return;
            const url = (r.imageId && await Engine.imageUrl(r.imageId)) || r.thumb;
            if (url) Kit.lightbox(url);
        },
        'ref-settings': () => Settings.open('style'),
        'ref-promote': btn => {
            const idx = Number(btn.dataset.i);
            const r = s.state?.refs?.[idx];
            if (!r) return;
            const p = Prefs.get();
            const savedSlots = (s.state.chars || []).filter(c => c.source === 'saved' && p.characters.some(x => x.id === c.id));
            const others = p.characters.filter(x => !savedSlots.some(c => c.id === x.id));
            const charChoices = [
                ...savedSlots.map(c => ({ label: `'${c.name}' 캐릭터 기본 레퍼런스로 저장`, sub: '이 장면 등장 인물', value: { kind: 'char', id: c.id, name: c.name } })),
                ...others.map(c => ({ label: `'${c.name}' 캐릭터 기본 레퍼런스로 저장`, sub: '등록 인물', value: { kind: 'char', id: c.id, name: c.name } }))
            ];
            Kit.menu(btn, [
                { header: '어디에 기본값으로 저장할까요?' },
                { label: '기본 스타일의 화풍 레퍼런스로 저장', sub: '모든 장면에 화풍(style)으로 적용', value: { kind: 'style' } },
                ...(charChoices.length ? [{ sep: true }, ...charChoices] : [])
            ], ({ value }) => {
                if (!value) return;
                if (value.kind === 'style') {
                    const entry = Refs.entry({ ...r, mode: r.mode || 'style', source: 'style', charId: '' });
                    Prefs.edit(d => { d.style.refs = [...(d.style.refs || []), entry]; });
                    s.state.refs[idx] = { ...entry };
                    draw();
                    Kit.toast({ title: '기본 화풍 레퍼런스로 저장했어요', kind: 'ok' });
                } else {
                    const entry = Refs.entry({ ...r, name: value.name || r.name, mode: r.mode === 'style' ? 'character' : r.mode, source: 'char', charId: value.id });
                    Prefs.edit(d => {
                        const target = d.characters.find(x => x.id === value.id);
                        if (target) target.refs = [...(target.refs || []), entry];
                    });
                    s.state.refs[idx] = { ...entry };
                    draw();
                    Kit.toast({ title: `'${value.name}' 캐릭터 레퍼런스로 저장했어요`, kind: 'ok' });
                }
            });
        },
        'reload-look': btn => {
            const c = s.state.chars[Number(btn.dataset.i)];
            const saved = Prefs.get().characters.find(x => x.id === c.id);
            if (!saved) { Kit.toast({ title: '저장된 인물을 찾지 못했어요', kind: 'err' }); return; }
            Object.assign(c, { look: Tags.join([saved.look, saved.outfit]), uc: saved.uc, name: saved.name });
            draw();
        },
        'show-in-chat': async () => {
            s.rec.index = s.view;
            await Vault.saveRecord(s.rec);
            const md = s.markdown?.isConnected ? s.markdown : Site.byKey(s.messageKey);
            if (md) Inline.render(md, s.rec);
            draw();
        },
        'load-prompt': () => {
            const shot = shotInView();
            if (!shot) return;
            s.state = Engine.copy(shot.state);
            if (shot.model && Models.ALL[shot.model]) s.model = shot.model;
            if (shot.gen) s.gen = { ...s.gen, ...shot.gen, seed: s.seedLocked ? s.gen.seed : '' };
            s.styleEdited = true;
            paintHeaderRight();
            draw();
            Kit.toast({ title: '프롬프트와 NAI 생성 옵션을 불러왔어요', kind: 'ok', body: Nai.formatGen(s.gen, s.model, { short: true }) });
        },
        'reuse-seed': () => {
            const shot = shotInView();
            if (!shot) return;
            s.gen.seed = String(shot.seed);
            s.seedLocked = true;
            draw();
            Kit.toast({ title: `시드 ${shot.seed} 고정됨`, kind: 'ok' });
        },
        'delete-view': async btn => {
            if (Kit.confirmTap(btn, '삭제')) await Engine.removeShot(s.roomId, s.messageKey, s.view);
        }
    };

    // ── 바깥에서 바뀐 것 반영 ──────────────────────────
    async function recordChanged(key) {
        if (!s || s.messageKey !== key) return;
        const me = s;
        const rec = (await Engine.records(me.roomId)).get(key) || null;
        if (s !== me) return;
        me.rec = rec;
        me.view = rec ? Math.min(me.view, rec.history.length - 1) : -1;
        draw();
    }

    function prefsChanged() {
        if (!s || busy()) return;
        const p = Prefs.get();
        const curStyle = Prefs.styleFor('', p);
        let changed = false;
        // 이 창에서 아직 옵션을 따로 안 건드렸을 때만 전역 설정 변경을 따라간다
        if (!s.dirty) {
            if (p.model !== s.model) { s.model = p.model; changed = true; }
            for (const k of GEN_COMPARE_KEYS) {
                if (s.gen[k] !== p.gen[k]) { s.gen[k] = p.gen[k]; changed = true; }
            }
        }
        const focused = s.win.el.getRootNode().activeElement;
        const editingStyle = focused && s.win.el.contains(focused) && focused.dataset?.bind?.startsWith('style.');
        if (s.state && !editingStyle) {
            if (curStyle.pos !== s.state.style.pos || curStyle.neg !== s.state.style.neg) {
                s.state.style = { pos: curStyle.pos, neg: curStyle.neg };
                s.styleEdited = false;
                changed = true;
            }
            if (!s.styleEdited) {
                const refSig = arr => (arr || []).map(r => `${r.imageId}|${r.source}|${r.charId}|${r.mode}|${r.strength}|${r.fidelity}|${r.enabled !== false}`).join(';');
                let synced = Refs.syncStyle(s.state.refs, curStyle.refs);
                for (const slot of s.state.chars || []) {
                    if (slot.source === 'saved' && slot.id) {
                        const saved = p.characters.find(x => x.id === slot.id);
                        if (saved) synced = Refs.syncChar(synced, slot.id, saved);
                    }
                }
                if (refSig(synced) !== refSig(s.state.refs)) {
                    s.state.refs = synced;
                    changed = true;
                }
            }
        }
        if (!changed) { update(); return; }
        paintHeaderRight();
        if (focused && s.win.el.contains(focused)) update(); else draw();   // 입력 중이면 통째로 다시 그리지 않는다
    }

    return { open, recordChanged, prefsChanged, refreshAnlas };
})();
