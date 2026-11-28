// Episode Maker — 지금 채팅의 전체 문맥을 읽고 다음 에피소드 3개를 제안한다.
const MODULE = 'episode_maker';
const VERSION = '0.1.2';

const DEFAULT_PROMPT = `[Pause the roleplay here. Do NOT continue the story and do NOT write the next reply. For this single response you are the story editor of this roleplay.]

Using everything above — the system instructions, the world info / lore, {{char}}'s character sheet, {{user}}'s persona sheet, and the whole chat so far — propose exactly 3 episode ideas for what could happen next.

Rules:
- Every idea must follow naturally from the current scene and respect the established facts, personalities, relationships, and world rules.
- The 3 ideas must clearly differ from each other in direction (not three versions of the same event).
- Each idea has a short title and a premise of 2-4 sentences, written in English as a plot direction (what happens, what is at stake, where the tension or charm lies) — not as a roleplay reply or prose scene.
- Do not decide {{user}}'s dialogue, choices, or feelings; leave room for {{user}} to act.
- Also give a natural Korean translation of each title and premise.

{{direction}}

Output ONLY this JSON, with no other text, no markdown, no code block:
{"episodes":[{"title_en":"...","en":"...","title_ko":"...","ko":"..."},{"title_en":"...","en":"...","title_ko":"...","ko":"..."},{"title_en":"...","en":"...","title_ko":"...","ko":"..."}]}`;

const DIRECTION_AUTO = 'Direction: none given. Choose the directions that best fit this story right now.';
const DIRECTION_MANUAL_HEAD = 'Direction requested by the user (all 3 ideas must follow it, while still differing from each other):';
const DIRECTION_MANUAL_TAIL = 'Anything not specified above, decide yourself so that it fits the characters and the story.';

// 손대지 않은 예전 기본 장르 목록은 새 목록으로 바꿔 준다
const OLD_GENRE_ITEMS = [
    '로맨스=romance\n일상=slice of life\n코미디=comedy\n드라마=drama\n미스터리=mystery\n스릴러=thriller\n액션=action\n모험=adventure\n호러=horror\n판타지=fantasy',
];
const GENRE_ITEMS = [
    '플러프=fluff (sweet, cozy, low-stakes)',
    '로맨스=romance',
    '로맨틱 코미디=romantic comedy',
    '일상=slice of life',
    '크랙=crack (absurd, over-the-top comedy)',
    '앵스트=angst (emotional pain and turmoil)',
    '허트/컴포트=hurt/comfort (one is hurt or struggling and the other cares for them)',
    '웜프=whump (the character is put through heavy suffering)',
    '비터스위트=bittersweet',
    '다크=dark (heavy, grim subject matter)',
    '데드 도브=dead dove: do not eat (dark themes played straight, not softened or redeemed)',
    '호러=horror',
    '미스터리=mystery',
    '액션/모험=action/adventure',
].join('\n');

const DEFAULT_GROUPS = [
    // 장르는 아오삼식 톤 태그 (그리팅 생성기와 같은 목록)
    { name: '장르', en: 'Genre / tone', items: GENRE_ITEMS },
    { name: '분위기', en: 'Mood', items: '달달한=sweet\n따뜻한=warm\n설레는=heart-fluttering\n유쾌한=playful\n잔잔한=calm and quiet\n애틋한=bittersweet\n긴장감=tense\n어두운=dark\n슬픈=sad\n관능적인=sensual' },
    { name: '전개', en: 'Development', items: '사건 발생=a sudden incident\n갈등=a conflict arises\n반전=an unexpected twist\n비밀이 드러남=a secret is revealed\n새 인물 등장=a new character appears\n장소 이동=a change of location\n시간 경과=a time skip\n관계 진전=the relationship moves forward\n쉬어가기=a quiet breather' },
];

const DEFAULTS = {
    prompt: DEFAULT_PROMPT,
    responseLength: 1500,
    insertTemplate: '{{title}}: {{text}}',
    autoSend: false,
    showKo: true,
    inputButton: true,
    mode: 'auto',
    groups: DEFAULT_GROUPS,
};

const ctx = () => SillyTavern.getContext();
let S;
const state = { view: 'make', busy: false, episodes: [], error: '', picked: {}, note: '', raw: '', chatId: null };
let $panel = null;
let popupOpen = false;

function loadSettings() {
    const es = ctx().extensionSettings;
    if (!es[MODULE]) es[MODULE] = {};
    S = es[MODULE];
    for (const k of Object.keys(DEFAULTS)) {
        if (S[k] === undefined) S[k] = structuredClone(DEFAULTS[k]);
    }
    for (const g of S.groups) {
        if (g.name === '장르' && OLD_GENRE_ITEMS.includes(String(g.items).trim())) { g.items = GENRE_ITEMS; g.en = 'Genre / tone'; }
    }
}
const save = () => ctx().saveSettingsDebounced();

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function parseItems(text) {
    return String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
        const i = l.indexOf('=');
        if (i < 0) return { label: l, en: l };
        return { label: l.slice(0, i).trim(), en: l.slice(i + 1).trim() || l.slice(0, i).trim() };
    }).filter((x) => x.label);
}

// ── 프롬프트 ─────────────────────────────────────────
function buildDirection() {
    if (S.mode !== 'manual') return DIRECTION_AUTO;
    const lines = [];
    for (const g of S.groups) {
        const sel = state.picked[g.name] || [];
        const items = parseItems(g.items).filter((x) => sel.includes(x.label)).map((x) => x.en);
        if (items.length) lines.push(`- ${g.en || g.name}: ${items.join(', ')}`);
    }
    const note = state.note.trim();
    if (note) lines.push(`- User's own instruction (may be written in Korean; follow it): ${note}`);
    if (!lines.length) return DIRECTION_AUTO;
    return [DIRECTION_MANUAL_HEAD, ...lines, DIRECTION_MANUAL_TAIL].join('\n');
}

function buildPrompt() {
    const p = S.prompt || DEFAULT_PROMPT;
    const d = buildDirection();
    return p.includes('{{direction}}') ? p.replace('{{direction}}', d) : `${p}\n\n${d}`;
}

// ── 응답 파싱 (깨진 답에서도 건진다) ─────────────────
function unescapeJsonStr(s) {
    try { return JSON.parse(`"${s}"`); } catch { return s.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\'); }
}

function normEp(o) {
    if (!o || typeof o !== 'object') return null;
    const en = String(o.en ?? o.premise_en ?? o.premise ?? o.text ?? '').trim();
    if (!en) return null;
    return {
        titleEn: String(o.title_en ?? o.title ?? '').trim(),
        en,
        titleKo: String(o.title_ko ?? '').trim(),
        ko: String(o.ko ?? o.premise_ko ?? o.korean ?? '').trim(),
    };
}

function parseEpisodes(raw) {
    let t = String(raw || '');
    t = t.replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, '').replace(/```(?:json)?/gi, '').trim();
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) {
        try {
            const j = JSON.parse(t.slice(a, b + 1));
            const arr = Array.isArray(j) ? j : (j.episodes || j.ideas || []);
            const out = arr.map(normEp).filter(Boolean);
            if (out.length) return out.slice(0, 3);
        } catch { /* 아래에서 조각을 건진다 */ }
    }
    // 객체 단위로 건지기
    const out = [];
    for (const m of t.matchAll(/\{[^{}]*"en"\s*:[^{}]*\}/g)) {
        try { const e = normEp(JSON.parse(m[0])); if (e) out.push(e); } catch { /* 다음 */ }
    }
    // 필드 단위로 건지기 (중간에 끊긴 답)
    const whole = out.splice(0);
    const field = (chunk, key) => {
        const m = chunk.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"?`));
        return m ? unescapeJsonStr(m[1]).trim() : '';
    };
    for (const chunk of t.split(/(?="title_en"\s*:)/).slice(1)) {
        const e = normEp({ title_en: field(chunk, 'title_en'), en: field(chunk, 'en'), title_ko: field(chunk, 'title_ko'), ko: field(chunk, 'ko') });
        if (e) out.push(e);
    }
    return (out.length > whole.length ? out : whole).slice(0, 3);
}

// ── 저장함 (채팅별: chatMetadata에 넣어 그 캐릭터의 그 대화에만 남는다) ──
function savedList() {
    const md = ctx().chatMetadata;
    if (!md) return [];
    if (!md[MODULE]) md[MODULE] = {};
    if (!Array.isArray(md[MODULE].saved)) md[MODULE].saved = [];
    return md[MODULE].saved;
}
const sameEp = (a, b) => a.en === b.en && a.titleEn === b.titleEn;
const isSaved = (ep) => savedList().some((x) => sameEp(x, ep));
function hasChat() { const c = ctx(); return !!c.getCurrentChatId?.() && (c.characterId !== undefined || !!c.groupId); }

async function toggleSave(ep) {
    if (!ep) return;
    if (!hasChat()) { toastr.warning('열린 채팅이 없어 저장할 수 없습니다.', 'Episode Maker'); return; }
    const list = savedList();
    const i = list.findIndex((x) => sameEp(x, ep));
    if (i >= 0) list.splice(i, 1);
    else list.push({ titleEn: ep.titleEn, en: ep.en, titleKo: ep.titleKo, ko: ep.ko, at: Date.now() });
    render();
    await ctx().saveMetadata();
}

// ── 생성 ─────────────────────────────────────────────
async function generate() {
    if (state.busy) return;
    const c = ctx();
    if (c.characterId === undefined && !c.groupId) {
        state.error = '먼저 채팅을 열어 주세요.';
        return render();
    }
    state.busy = true; state.error = ''; state.episodes = []; state.raw = '';
    state.chatId = c.getCurrentChatId?.();
    render();
    try {
        // generateQuietPrompt = 평소 한 턴과 같은 프롬프트(프리셋·로어북·시트·채팅)를 그대로 만들고 끝에 지시만 붙인다
        const raw = await c.generateQuietPrompt({ quietPrompt: buildPrompt(), responseLength: Number(S.responseLength) || 1500 });
        state.raw = String(raw || '');
        const eps = parseEpisodes(raw);
        if (!String(raw || '').trim()) state.error = '모델이 빈 답을 보냈습니다. 추론 모델이면 설정의 "최대 응답 토큰"을 올려 보세요.';
        else if (!eps.length) state.error = '답을 읽지 못했습니다. 다시 시도해 주세요.';
        else if (eps.length < 3) state.error = `에피소드를 ${eps.length}개만 읽었습니다(답이 중간에 끊긴 듯합니다). "최대 응답 토큰"을 올려 보세요.`;
        state.episodes = eps;
    } catch (e) {
        console.error('[Episode Maker]', e);
        state.error = `생성 실패: ${e?.message || e || '중단됨'}`;
    } finally {
        state.busy = false;
        render();
        $panel?.find('.epm-results')[0]?.scrollIntoView({ block: 'nearest' });
    }
}

function choose(ep) {
    if (!ep) return;
    // 한글 번역은 넣지 않는다. 영문만.
    const tpl = S.insertTemplate || '{{text}}';
    let text = tpl.replaceAll('{{title}}', ep.titleEn).replaceAll('{{text}}', ep.en);
    if (!ep.titleEn) text = text.replace(/^\s*[:\-—]\s*/, '');
    const ta = document.getElementById('send_textarea');
    if (!ta) return;
    ta.value = text;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('dialog[open] .popup-button-ok')?.click();
    if (S.autoSend) setTimeout(() => document.getElementById('send_but')?.click(), 150);
    else { toastr.success('영문 에피소드를 입력창에 넣었습니다.', 'Episode Maker'); ta.focus(); }
}

// ── 팝업 UI ──────────────────────────────────────────
function render() {
    if (!$panel) return;
    const keep = $panel.closest('.popup-content, .popup-body').scrollTop?.() ?? 0;
    const manual = S.mode === 'manual';
    const chips = S.groups.map((g) => {
        const sel = state.picked[g.name] || [];
        const items = parseItems(g.items).map((x) =>
            `<div class="epm-chip ${sel.includes(x.label) ? 'epm-sel' : ''}" role="button" tabindex="0" data-g="${esc(g.name)}" data-k="${esc(x.label)}">${esc(x.label)}</div>`).join('');
        return `<div class="epm-group"><div class="epm-glabel">${esc(g.name)}</div><div class="epm-chips">${items}</div></div>`;
    }).join('');

    const saved = savedList();
    const showSaved = state.view === 'saved';
    const list = showSaved ? saved : state.episodes;
    const cards = list.map((ep, i) => `
        <div class="epm-card">
            <div class="epm-num">${i + 1}</div>
            <div class="epm-body">
                <div class="epm-title">${esc(ep.titleEn || `Episode ${i + 1}`)}</div>
                <div class="epm-en">${esc(ep.en)}</div>
                ${S.showKo && (ep.ko || ep.titleKo) ? `<div class="epm-ko"><div class="epm-kotag">한글 번역 · 입력되지 않음</div>${ep.titleKo ? `<div class="epm-kotitle">${esc(ep.titleKo)}</div>` : ''}<div>${esc(ep.ko)}</div></div>` : ''}
                <div class="epm-cardbtns">
                    ${showSaved
        ? `<div class="epm-del" role="button" tabindex="0" data-i="${i}"><i class="fa-solid fa-trash"></i> 삭제</div>`
        : `<div class="epm-save ${isSaved(ep) ? 'epm-sel' : ''}" role="button" tabindex="0" data-i="${i}"><i class="fa-solid fa-bookmark"></i> ${isSaved(ep) ? '저장됨' : '저장하기'}</div>`}
                    <div class="epm-pick" role="button" tabindex="0" data-i="${i}"><i class="fa-solid fa-check"></i> 선택</div>
                </div>
            </div>
        </div>`).join('');

    $panel.html(`
        <div class="epm-head"><i class="fa-solid fa-clapperboard"></i> 에피소드 메이커 <span class="epm-ver">v${VERSION}</span></div>
        <div class="epm-tabs">
            <div class="epm-tab ${!showSaved && !manual ? 'epm-sel' : ''}" role="button" tabindex="0" data-mode="auto"><i class="fa-solid fa-wand-magic-sparkles"></i> 자동</div>
            <div class="epm-tab ${!showSaved && manual ? 'epm-sel' : ''}" role="button" tabindex="0" data-mode="manual"><i class="fa-solid fa-sliders"></i> 수동</div>
            <div class="epm-tab ${showSaved ? 'epm-sel' : ''}" role="button" tabindex="0" data-mode="saved"><i class="fa-solid fa-bookmark"></i> 저장함 <span class="epm-count">${saved.length}</span></div>
        </div>
        ${showSaved ? `<div class="epm-hint">이 대화에 저장해 둔 에피소드 후보입니다. 다른 대화에는 보이지 않습니다.</div>
        ${saved.length ? '' : '<div class="epm-empty">아직 저장한 후보가 없습니다. 제안받은 카드에서 "저장하기"를 눌러 보세요.</div>'}
        <div class="epm-results">${cards}</div>` : `
        <div class="epm-hint">${manual ? '원하는 방향을 고르거나 직접 적어 주세요. 고르지 않은 부분은 AI가 이야기에 맞게 정합니다.' : '지금까지의 이야기를 읽고 AI가 알아서 3개를 제안합니다.'}</div>
        ${manual ? `<div class="epm-manual">${chips}
            <textarea class="epm-note text_pole" rows="2" placeholder="직접 입력 (예: 둘이 처음으로 크게 다투는 이야기)">${esc(state.note)}</textarea></div>` : ''}
        <div class="epm-actions">
            ${state.busy
        ? '<div class="epm-go epm-busy"><i class="fa-solid fa-spinner fa-spin"></i> 읽고 구상하는 중…</div><div class="epm-stop" role="button" tabindex="0"><i class="fa-solid fa-stop"></i> 중단</div>'
        : `<div class="epm-go" role="button" tabindex="0"><i class="fa-solid fa-${state.episodes.length ? 'rotate' : 'play'}"></i> ${state.episodes.length ? '다시 제안받기' : '에피소드 3개 제안받기'}</div>`}
        </div>
        ${state.error ? `<div class="epm-error"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(state.error)}</div>` : ''}
        <div class="epm-results">${cards}</div>
        ${state.error && state.raw && !state.episodes.length ? `<details class="epm-raw"><summary>모델이 보낸 원문 보기</summary><pre>${esc(state.raw)}</pre></details>` : ''}`}
    `);
    const sc = $panel.closest('.popup-content, .popup-body');
    if (sc.length) sc.scrollTop(keep);
}

function onActivate(sel, fn) {
    $panel.on('click', sel, function (e) { fn.call(this, e); });
    $panel.on('keydown', sel, function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); fn.call(this, e); }
    });
}

function buildPanel() {
    $panel = $('<div id="epm_panel"></div>');
    onActivate('.epm-tab', function () {
        if (this.dataset.mode === 'saved') state.view = 'saved';
        else { state.view = 'make'; S.mode = this.dataset.mode; save(); }
        render();
    });
    const shown = () => (state.view === 'saved' ? savedList() : state.episodes);
    onActivate('.epm-save', function () { toggleSave(state.episodes[Number(this.dataset.i)]); });
    onActivate('.epm-del', function () { toggleSave(savedList()[Number(this.dataset.i)]); });
    onActivate('.epm-chip', function () {
        const g = this.dataset.g, k = this.dataset.k;
        const arr = state.picked[g] || (state.picked[g] = []);
        const i = arr.indexOf(k);
        if (i >= 0) arr.splice(i, 1); else arr.push(k);
        this.classList.toggle('epm-sel', i < 0);
    });
    onActivate('.epm-go[role=button]', () => generate());
    onActivate('.epm-stop', () => ctx().stopGeneration?.());
    onActivate('.epm-pick', function () { choose(shown()[Number(this.dataset.i)]); });
    $panel.on('input', '.epm-note', function () { state.note = this.value; });
    $panel.on('keydown', '.epm-note', (e) => { if (e.key === 'Enter') e.stopPropagation(); });
}

async function open() {
    if (popupOpen) return;
    if (!$panel) buildPanel();
    const c = ctx();
    if (state.chatId !== null && state.chatId !== c.getCurrentChatId?.()) { state.episodes = []; state.error = ''; state.raw = ''; }
    render();
    popupOpen = true;
    try {
        await c.callGenericPopup($panel, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: '닫기', allowVerticalScrolling: true });
    } finally { popupOpen = false; }
}

// ── 설정 패널 ────────────────────────────────────────
function buildSettings() {
    const groupsHtml = () => S.groups.map((g, i) => `
        <div class="epm-sgroup" data-i="${i}">
            <div class="epm-srow">
                <input class="text_pole epm-gname" value="${esc(g.name)}" placeholder="묶음 이름">
                <input class="text_pole epm-gen" value="${esc(g.en)}" placeholder="English name">
                <div class="menu_button epm-gdel" title="묶음 삭제"><i class="fa-solid fa-trash"></i></div>
            </div>
            <textarea class="text_pole epm-gitems" rows="4" placeholder="표시=english (한 줄에 하나)">${esc(g.items)}</textarea>
        </div>`).join('');

    const $s = $(`
    <div class="inline-drawer" id="epm_settings">
        <div class="inline-drawer-toggle inline-drawer-header"><b>Episode Maker <small>v${VERSION}</small></b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
        <div class="inline-drawer-content"><div class="epm-swrap">
            <div class="menu_button menu_button_icon epm-sopen"><i class="fa-solid fa-clapperboard"></i><span>에피소드 메이커 열기</span></div>
            <label class="checkbox_label"><input type="checkbox" class="epm-c" data-k="inputButton"><span>입력창 옆에 버튼 표시</span></label>
            <label class="checkbox_label"><input type="checkbox" class="epm-c" data-k="showKo"><span>한글 번역 표시</span></label>
            <label class="checkbox_label"><input type="checkbox" class="epm-c" data-k="autoSend"><span>선택하면 바로 전송 (끄면 입력창에만 넣음)</span></label>
            <label>최대 응답 토큰 <small>(추론 모델은 넉넉히)</small><input type="number" class="text_pole epm-v" data-k="responseLength" min="300" step="100"></label>
            <label>입력창에 넣는 형식 <small>({{title}} 제목, {{text}} 내용 — 영문만 들어감)</small><input class="text_pole epm-v" data-k="insertTemplate"></label>
            <details><summary>수동 모드 키워드</summary>
                <small>한 줄에 하나씩 <code>표시=english</code> 형식. 왼쪽은 버튼 글자, 오른쪽은 AI에게 전달되는 영어.</small>
                <div class="epm-sgroups">${groupsHtml()}</div>
                <div class="epm-srow"><div class="menu_button epm-gadd"><i class="fa-solid fa-plus"></i> 묶음 추가</div><div class="menu_button epm-greset">기본값으로</div></div>
            </details>
            <details><summary>지시 프롬프트</summary>
                <small><code>{{direction}}</code> 자리에 자동/수동 방향이 들어갑니다. 출력 JSON 형식은 바꾸지 마세요.</small>
                <textarea class="text_pole epm-v" data-k="prompt" rows="12"></textarea>
                <div class="menu_button epm-preset">기본값으로</div>
            </details>
        </div></div>
    </div>`);

    const fill = () => {
        $s.find('.epm-c').each(function () { this.checked = !!S[this.dataset.k]; });
        $s.find('.epm-v').each(function () { this.value = S[this.dataset.k]; });
    };
    fill();
    $s.on('change', '.epm-c', function () { S[this.dataset.k] = this.checked; save(); applyInputButton(); render(); });
    $s.on('input', '.epm-v', function () { S[this.dataset.k] = this.type === 'number' ? Number(this.value) : this.value; save(); });
    $s.on('click', '.epm-sopen', () => { open(); });
    $s.on('click', '.epm-preset', () => { S.prompt = DEFAULT_PROMPT; save(); fill(); });
    const regroup = () => { $s.find('.epm-sgroups').html(groupsHtml()); state.picked = {}; save(); render(); };
    $s.on('input', '.epm-gname, .epm-gen, .epm-gitems', function () {
        const g = S.groups[Number($(this).closest('.epm-sgroup').data('i'))];
        if (!g) return;
        if (this.classList.contains('epm-gname')) g.name = this.value;
        else if (this.classList.contains('epm-gen')) g.en = this.value;
        else g.items = this.value;
        save();
    });
    $s.on('click', '.epm-gdel', function () { S.groups.splice(Number($(this).closest('.epm-sgroup').data('i')), 1); regroup(); });
    $s.on('click', '.epm-gadd', () => { S.groups.push({ name: '새 묶음', en: 'Category', items: '' }); regroup(); });
    $s.on('click', '.epm-greset', () => { S.groups.splice(0, S.groups.length, ...structuredClone(DEFAULT_GROUPS)); regroup(); });
    $('#extensions_settings').append($s);
}

// ── 진입 버튼 ────────────────────────────────────────
function applyInputButton() {
    $('#epm_input_btn').toggleClass('epm-hidden', !S.inputButton);
}

function addEntryPoints() {
    const $menu = $(`<div class="extension_container" id="epm_menu"><div class="list-group-item flex-container flexGap5 interactable" tabindex="0"><div class="fa-solid fa-clapperboard extensionsMenuExtensionButton"></div><span>에피소드 메이커</span></div></div>`);
    $menu.on('click', () => { open(); });
    $('#extensionsMenu').append($menu);
    const $btn = $('<div id="epm_input_btn" class="fa-solid fa-clapperboard interactable" tabindex="0" title="에피소드 메이커"></div>');
    $btn.on('click', () => { open(); });
    $('#rightSendForm').prepend($btn);
    applyInputButton();
}

jQuery(async () => {
    loadSettings();
    buildSettings();
    addEntryPoints();
    const c = ctx();
    c.eventSource.on(c.eventTypes.CHAT_CHANGED, () => {
        if (state.busy) return;
        state.episodes = []; state.error = ''; state.raw = ''; state.chatId = null; state.view = 'make';
        render();
    });
    globalThis.EpisodeMaker = { state, get settings() { return S; }, open, generate, buildPrompt, savedList, parseEpisodes, VERSION };
});
