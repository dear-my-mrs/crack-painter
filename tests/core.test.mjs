// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { Tags, Refs, Compose, Plan, Nai, Chars, loadPrefsAndAnalyst } from './load.mjs';

const V5 = 'nai-diffusion-5-full';
const V45 = 'nai-diffusion-4-5-full';

test('쉼표로 나누기: 가중치 묶음과 괄호는 한 덩어리', () => {
    assert.deepEqual(Tags.split('a, 1.2::b, c::, {d, e}, (f), -1::g::'), ['a', '1.2::b, c::', '{d, e}', '(f)', '-1::g::']);
    assert.deepEqual(Tags.split(''), []);
});

test('태그 종류', () => {
    for (const t of ['artist:foo', '0.8::artist:bar::', 'wlop (artist)', 'year 2024', '2020s', 'watercolor (medium)', 'anime style', 'official art']) assert.equal(Tags.kind(t), 'style', t);
    for (const t of ['masterpiece', 'very aesthetic', 'best quality', 'absurdres', '{{masterpiece}}']) assert.equal(Tags.kind(t), 'quality', t);
    for (const t of ['1girl', '2boys', '6+girls', 'solo', 'multiple girls']) assert.equal(Tags.kind(t), 'count', t);
    for (const t of ['long hair', 'black hair', 'red eyes', 'ponytail', 'blunt bangs', 'dark skin']) assert.equal(Tags.kind(t), 'appearance', t);
    for (const t of ['sitting', 'indoors', 'hair blowing', 'wet hair', 'closed eyes', 'standing by window']) assert.equal(Tags.kind(t), 'other', t);
});

const sample = () => ({
    style: { pos: 'artist:foo, masterpiece', neg: 'lowres' },
    scene: { tags: 'cowboy shot, 1girl, indoors, Minji, long hair, artist:bar, window', caption: 'Light falls from the left.', count: '' },
    chars: [
        { id: 'a', name: 'Minji', aliases: ['민지'], look: '1girl, black hair, long hair, artist:zzz, school uniform', action: 'sitting, 민지, smile, masterpiece', caption: 'She looks out.', uc: '', position: 'left' },
        { id: 'b', name: '준호', aliases: [], look: '1boy, short hair', action: 'standing, 준호', caption: '', uc: 'extra arms', position: 'right' }
    ],
    neg: ''
});

test('캐릭터 칸의 작가 태그는 베이스로 올라간다', () => {
    const a = Compose.build(sample(), V5);
    assert.match(a.base, /^artist:foo, masterpiece, artist:zzz,/);
    for (const c of a.chars) assert.doesNotMatch(c.prompt, /artist:|masterpiece/);
    assert.ok(a.notes.some(n => /베이스로 옮겼어/.test(n.text)));
});

test('AI 장면 칸의 작가·인원수·외형·이름은 빠진다', () => {
    const a = Compose.build(sample(), V5);
    assert.doesNotMatch(a.base, /artist:bar|long hair|Minji/);
    assert.equal(a.base.match(/1girl/g).length, 1);
    assert.match(a.base, /1girl, 1boy, cowboy shot, indoors, window/);
});

test('캐릭터 칸: girl/boy, 이름 빠짐, 외형→행동→문장 순서', () => {
    const [m, j] = Compose.build(sample(), V5).chars;
    assert.equal(m.prompt, 'girl, black hair, long hair, school uniform, sitting, smile, She looks out.');
    assert.equal(j.prompt, 'boy, short hair, standing');
    assert.equal(j.uc, 'extra arms');
});

test('V4.5는 문장을 안 보내고 512 합산 예산', () => {
    const a = Compose.build(sample(), V45);
    assert.doesNotMatch(a.base, /Light falls/);
    assert.doesNotMatch(a.chars[0].prompt, /She looks out/);
    assert.equal(a.budget.shared, true);
    assert.equal(a.budget.used, a.budget.base + a.budget.chars);
    assert.equal(a.budget.limit, 512);
});

test('V5 예산: 베이스+퀄리티+캐릭터 긍정 합산 및 UC 프리셋 포함 네거티브 계산', () => {
    const a = Compose.build(sample(), V5);
    assert.equal(a.budget.shared, false);
    assert.equal(a.budget.used, a.budget.base + a.budget.chars);
    assert.equal(a.budget.limit, 1471);

    const withGen = Compose.build(sample(), V5, Nai.GEN_DEFAULTS);
    assert.ok(withGen.budget.quality > 0);
    assert.equal(withGen.budget.used, withGen.budget.base + withGen.budget.quality + withGen.budget.chars);
    assert.ok(withGen.budget.neg.preset > 0);
    assert.equal(withGen.budget.neg.used, withGen.budget.neg.fullBase + withGen.budget.neg.chars);

    // V5에서도 캐릭터 프롬프트가 길어져 한도를 넘으면 초과 경고가 뜬다
    const overChar = sample();
    overChar.chars[0].look = Array.from({ length: 650 }, (_, i) => `tag number ${i}`).join(', ');
    const overBuilt = Compose.build(overChar, V5, Nai.GEN_DEFAULTS);
    assert.equal(overBuilt.budget.over, true);
    assert.ok(overBuilt.notes.some(n => n.critical && /1471/.test(n.text)));
});

test('토큰 추정(가중치·괄호 제외), 스타일 의도적 중복 보존, 가중치(::) 문법 검사, 옵션 요약', () => {
    assert.equal(Tags.tokens(''), 0);
    assert.equal(Tags.tokens('1.35::short forehead, low natural hairline::'), Tags.tokens('short forehead, low natural hairline'));
    assert.equal(Tags.tokens('{{masterpiece}}'), Tags.tokens('masterpiece'));

    // 정상 가중치 문법
    assert.deepEqual(Tags.lintWeights('1.1::artist:hwan (mob hwan)::, 0.9::artist:mgong520 ::, -2::muted color::, 2::young man,:: 1.1::half-closed eyes::'), []);
    // 깨진 가중치 문법
    assert.ok(Tags.lintWeights('1.2::looking at viewer.::').some(m => /마침표/.test(m)));
    assert.ok(Tags.lintWeights('1.2::close-up-::').some(m => /하이픈/.test(m)));
    assert.ok(Tags.lintWeights('2::a, 1.1::b::, c::').some(m => /겹쳐/.test(m)));
    assert.ok(Tags.lintWeights('solo, bad::, smile').some(m => /여는/.test(m)));
    assert.ok(Tags.lintWeights('1.4::broad shoulders, tall').some(m => /닫히지/.test(m)));
    assert.ok(Tags.lintWeights('0.9::artist:mgong520::').some(m => /숫자로 끝나는/.test(m)));

    // 기본 스타일에 사용자가 의도적으로 두 번 넣은 태그는 삭제하지 않는다
    const st = sample();
    st.style.pos = 'artist:foo, very aesthetic, masterpiece, year 2025, very aesthetic, masterpiece';
    st.scene.tags = '1.2::indoors.::';
    const built = Compose.build(st, V5, Nai.GEN_DEFAULTS);
    assert.equal(built.base.match(/very aesthetic/g).length, 2);
    assert.equal(built.budget.syntaxErrors.length, 1);
    assert.ok(built.notes.some(n => n.level === 'error' && /장면 태그/.test(n.text)));

    // NAI 생성 파라미터 한 줄 포맷
    assert.match(Nai.formatGen({ ...Nai.GEN_DEFAULTS, steps: 23, scaleV5: 5.3 }, V5), /NAI V5 Full · 832×1216 · 23스텝 · CFG 5\.3/);
});

test('예산 넘으면 경고', () => {
    const st = sample();
    st.chars[0].look = Array.from({ length: 300 }, (_, i) => `tag number ${i}`).join(', ');
    const a = Compose.build(st, V45);
    assert.equal(a.budget.over, true);
    assert.ok(a.notes.some(n => n.level === 'warn' && /512/.test(n.text)));
});

test('인원수를 직접 쓰면 자동값 대신', () => {
    const st = sample();
    st.scene.count = '2girls';
    assert.match(Compose.build(st, V5).base, /artist:zzz, 2girls, cowboy shot/);
});

test('꺼진 캐릭터와 최대 인원', () => {
    const st = sample();
    st.chars[1].enabled = false;
    const a = Compose.build(st, V5);
    assert.equal(a.chars.length, 1);
    assert.match(a.base, /, 1girl, solo, /);
    const many = sample();
    many.chars = Array.from({ length: 8 }, (_, i) => ({ id: `x${i}`, name: `n${i}`, look: 'girl', action: '' }));
    const b = Compose.build(many, V45);
    assert.equal(b.chars.length, 6);
    assert.equal(b.count, '6+girls');
});

test('한 명이면 solo, AI가 쓴 solo 는 겹치지 않음', () => {
    const st = sample();
    st.chars = [st.chars[0]];
    st.scene.tags = 'solo, indoors';
    const a = Compose.build(st, V5);
    assert.equal(a.base.match(/solo/g).length, 1);
    assert.match(a.base, /artist:zzz, 1girl, solo, indoors/);
});

test('빈 캐릭터 칸은 인원수에 들어가지 않는다', () => {
    const st = sample();
    st.chars.push({ id: 'z', name: '빈칸', look: '', action: '' });
    assert.match(Compose.build(st, V5).base, /, 1girl, 1boy, cowboy shot/);
});

test('위치 → center, V4.5 격자', () => {
    assert.deepEqual(Compose.center('left', 0, 2, false), { x: 0.3, y: 0.5 });
    assert.deepEqual(Compose.center(null, 0, 1, false), { x: 0.5, y: 0.5 });
    assert.ok([0.1, 0.3, 0.5, 0.7, 0.9].includes(Compose.center(null, 1, 3, true).x));
});

test('장면 계획 → 상태', () => {
    const lib = [{ id: 'a', name: '민지', aliases: ['Minji'], look: 'girl, black hair', outfit: 'white shirt, jacket', uc: '' }];
    const plan = {
        insertAfterParagraph: '2', title: '창가',
        scene: { composition: 'upper body', tags: 'indoors', caption: '' },
        characters: [
            { name: 'Minji', tags: 'sitting', outfit: { mode: 'modify', remove: 'jacket', add: 'rolled up sleeves' }, position: 'left' },
            { id: 'a', name: '민지', tags: 'dup' },
            { name: '점원', look: '1boy, apron', tags: 'standing' }
        ]
    };
    const st = Plan.toState(plan, lib, { pos: 'artist:x', neg: '' });
    assert.equal(st.paragraph, 2);
    assert.equal(st.chars.length, 2);
    assert.equal(st.chars[0].look, 'girl, black hair, white shirt, rolled up sleeves');
    assert.equal(st.chars[0].source, 'saved');
    assert.equal(st.chars[1].source, 'extra');
    assert.equal(st.scene.tags, 'upper body, indoors');
    assert.equal(st.style.pos, 'artist:x');
});

test('JSON 꺼내기', () => {
    assert.deepEqual(Plan.parse('```json\n{"a":1}\n```'), { a: 1 });
    assert.deepEqual(Plan.parse('앞말 {"a":2} 뒷말'), { a: 2 });
    assert.throws(() => Plan.parse('없음'));
});

test('NAI V5 요청: 베이스와 캐릭터 칸이 나뉜다', () => {
    const p = Nai.payload(Compose.build(sample(), V5), { ...Nai.GEN_DEFAULTS, useCoords: true }, 123);
    const v4 = p.parameters.v4_prompt;
    assert.equal(p.parameters.params_version, 4);
    assert.equal(p.input, v4.caption.base_caption);
    assert.match(v4.caption.base_caption, /^artist:foo/);
    assert.match(v4.caption.base_caption, /very aesthetic, masterpiece, no text$/);
    assert.equal(v4.caption.char_captions.length, 2);
    assert.equal(v4.use_coords, true);
    assert.equal(p.parameters.v4_negative_prompt.caption.char_captions[1].char_caption, 'extra arms');
    assert.match(p.parameters.negative_prompt, /lowres/);
    assert.equal(p.parameters.seed, 123);
});

test('NAI V4.5 요청', () => {
    const p = Nai.payload(Compose.build(sample(), V45), Nai.GEN_DEFAULTS, 1);
    assert.equal(p.parameters.params_version, 3);
    assert.equal(p.parameters.qualityToggle, true);
    assert.equal(p.parameters.v4_prompt.use_coords, false);
    assert.equal(p.parameters.ucPreset, 0);
    assert.equal(p.parameters.scale, 6);
});

test('NAI 응답에서 그림 꺼내기', () => {
    const png = n => [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 1, 0x49, 0x48, 0x44, 0x52, n, 0, 0, 0, 0, 0, 0, 0, 0, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82];
    assert.equal(Nai.image(new Uint8Array(png(1)).buffer).type, 'image/png');
    const stream = new Uint8Array([0x93, 0xA5, 1, 2, ...png(1), 9, 9, ...png(7), 0xC0]);
    assert.equal(Nai.image(stream.buffer).size, png(7).length);
    assert.throws(() => Nai.image(new TextEncoder().encode('{"statusCode":402,"message":"Not enough Anlas"}').buffer), /Not enough Anlas/);
});

test('Claude API 요청 형식과 생각 깊이 폴백', async () => {
    const calls = [];
    const { Analyst } = loadPrefsAndAnalyst({
        httpSend: async req => {
            calls.push(structuredClone(req));
            if (calls.length === 1 && req.data.thinking) {
                throw Object.assign(new Error('thinking unsupported'), { status: 400 });
            }
            return { content: [{ type: 'text', text: '{"ok":true,"insertAfterParagraph":0,"scene":{},"characters":[]}' }] };
        }
    });
    assert.ok(Analyst.CLAUDE_MODELS.some(([id]) => id === 'claude-sonnet-5-5'));
    const plan = await Analyst.run(
        { characters: [], note: '', context: '', paragraphs: [{ index: 0, text: '안녕' }], people: 'auto', camera: 'pov' },
        {
            prefs: { model: V5, analyzer: { provider: 'claude', claudeModel: 'claude-sonnet-5-5', thinking: 'deep' } },
            keys: { claudeKey: 'sk-ant-test-key' }
        }
    );
    assert.equal(plan.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(calls[0].headers['x-api-key'], 'sk-ant-test-key');
    assert.equal(calls[0].headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(calls[0].data.thinking.budget_tokens, 4096);
    assert.equal(calls[0].data.temperature, undefined);
    assert.equal(calls[1].data.thinking, undefined);
    assert.equal(calls[1].data.temperature, undefined);
    assert.equal(calls[1].data.max_tokens, 2500);
    await Analyst.ping('claude', 'sk-ant-test-key', 'claude-sonnet-5-5');
    assert.equal(calls[2].data.temperature, undefined);
});

test('설정 백업과 복원 (키 선택, 캐릭터 병합, v1 호환)', () => {
    const a = loadPrefsAndAnalyst();
    a.Prefs.edit(d => {
        d.analyzer.provider = 'claude';
        d.analyzer.claudeModel = 'claude-opus-5-5';
        d.style = { pos: 'artist:foo', neg: 'lowres' };
        d.presets.push({ id: 'ps_1', name: '수채화', pos: 'watercolor', neg: '' });
        d.characters.push({ id: 'ch_1', name: '민지', aliases: ['Minji'], look: '1girl, black hair', outfit: 'shirt', uc: '' });
        d.rooms.r1 = { chars: ['ch_1'], note: '학교' };
    });
    a.Prefs.setKey('naiKey', 'pst-123');
    a.Prefs.setKey('claudeKey', 'sk-ant-999');

    const noKey = a.Prefs.backup(false);
    assert.equal(noKey.keys, undefined);
    const withKey = a.Prefs.backup(true);
    assert.equal(withKey.keys.claudeKey, 'sk-ant-999');

    const b = loadPrefsAndAnalyst();
    b.Prefs.edit(d => {
        d.characters.push({ id: 'ch_existing', name: '민지', aliases: [], look: 'old', outfit: '', uc: '' });
    });
    const counts = b.Prefs.restore(withKey);
    assert.deepEqual(counts, { characters: 1, presets: 1, rooms: 1, keys: 2 });
    const restored = b.Prefs.get();
    assert.equal(restored.analyzer.provider, 'claude');
    assert.equal(restored.analyzer.claudeModel, 'claude-opus-5-5');
    assert.equal(restored.characters.length, 1);
    assert.equal(restored.characters[0].id, 'ch_existing');
    assert.equal(restored.characters[0].look, '1girl, black hair');
    assert.deepEqual(restored.rooms.r1.chars, ['ch_existing']);
    assert.equal(b.Prefs.keys().claudeKey, 'sk-ant-999');

    // v1(2.0.1) 백업 호환 및 잘못된 파일 거부
    const c = loadPrefsAndAnalyst();
    const v1Counts = c.Prefs.restore({
        app: 'crack-painter', kind: 'settings-backup', version: 1,
        settings: { base: 'artist:v1', baseNeg: 'bad' },
        works: [{ name: '작품', chars: [{ name: '이안', look: '1boy, silver hair', outfit: 'coat', uc: '' }] }],
        keys: { nai: 'pst-v1', claude: 'sk-ant-v1' }
    });
    assert.equal(v1Counts.characters, 1);
    assert.equal(v1Counts.keys, 2);
    assert.equal(c.Prefs.get().style.pos, 'artist:v1');
    assert.equal(c.Prefs.keys().claudeKey, 'sk-ant-v1');
    assert.throws(() => c.Prefs.restore({ app: 'other' }), /백업 파일이 아니에요/);
});

test('카메라 기본값: 2::pov, portrait, candid shot:: 적용 및 중복 제거', () => {
    const { Analyst } = loadPrefsAndAnalyst();
    const prompt = Analyst.user({
        characters: [], note: '', context: '', paragraphs: [{ index: 0, text: '안녕' }], people: 'auto', camera: 'pov'
    });
    assert.match(prompt, /2::pov, portrait, candid shot::/);
    assert.doesNotMatch(prompt, /pov, candid shot, snapshot/);

    const st = { scene: { tags: 'pov, portrait, candid shot, snapshot, indoors, warm lighting' } };
    Plan.applyCamera(st, 'pov');
    assert.equal(st.scene.tags, '2::pov, portrait, candid shot::, indoors, warm lighting');

    const free = { scene: { tags: 'cowboy shot, indoors' } };
    Plan.applyCamera(free, 'free');
    assert.equal(free.scene.tags, 'cowboy shot, indoors');

    // Compose를 거쳐도 가중치 묶음 2::pov, portrait, candid shot:: 가 깨지지 않는다
    const built = Compose.build({
        style: { pos: 'artist:foo', neg: '' },
        scene: { tags: st.scene.tags, caption: '', count: '' },
        chars: [{ id: 'a', name: '민지', look: '1girl, black hair', action: 'smile', caption: '', uc: '' }],
        neg: ''
    }, V5);
    assert.match(built.base, /1girl, solo, 2::pov, portrait, candid shot::, indoors, warm lighting/);
});

test('캐릭터 복사·붙여넣기 파서 (블록, 한 줄, NAI 오토세이버 JSON, 태그 덩어리)', () => {
    const formatted = Chars.format([
        { name: '소랑', aliases: ['랑이'], look: '1boy, white hair, green eyes', outfit: 'black coat', uc: 'beard' },
        { name: '이안', aliases: [], look: '1boy, silver hair', outfit: '', uc: '' }
    ]);
    const parsed = Chars.parse(formatted);
    assert.equal(parsed.chars.length, 2);
    assert.deepEqual(parsed.chars[0], { name: '소랑', aliases: ['랑이'], look: '1boy, white hair, green eyes', outfit: 'black coat', uc: 'beard' });
    assert.equal(parsed.chars[1].name, '이안');

    // 한 줄씩 이름: 태그
    const lines = Chars.parse('민지: 1girl, black hair\n준호: 1boy, short hair');
    assert.equal(lines.chars.length, 2);
    assert.equal(lines.chars[0].name, '민지');
    assert.equal(lines.chars[1].look, '1boy, short hair');

    // 순수 태그 덩어리 (artist: 나 2::...:: 는 이름으로 오인하지 않음)
    const raw = Chars.parse('1boy, 2::broad shoulders::, white hair, green eyes');
    assert.equal(raw.chars.length, 1);
    assert.equal(raw.chars[0].name, '');
    assert.match(raw.chars[0].look, /broad shoulders/);

    // NAI 오토세이버 대기열 JSON: 여러 장면에서 공통 외형만 추출
    const nai = Chars.fromJson({
        app: 'NAI-Auto-Saver',
        queue: {
            items: [
                { title: '소랑_기쁨', basePrompt: 'artist:foo, masterpiece', baseNegativePrompt: 'lowres', characterPrompt: 'solo, 1boy, white hair, green eyes, smile, cafe', negativePrompt: 'beard', axes: { char: '소랑' } },
                { title: '소랑_분노', basePrompt: 'artist:foo, masterpiece', baseNegativePrompt: 'lowres', characterPrompt: 'solo, 1boy, white hair, green eyes, angry, bedroom', negativePrompt: 'beard', axes: { char: '소랑' } }
            ]
        }
    });
    assert.equal(nai.chars.length, 1);
    assert.equal(nai.chars[0].name, '소랑');
    assert.equal(nai.chars[0].look, '1boy, white hair, green eyes');
    assert.equal(nai.chars[0].uc, 'beard');
    assert.equal(nai.style.pos, 'artist:foo, masterpiece');
});

test('캐릭터 일괄 등록 및 같은 스토리 새 채팅방 캐스트 자동 상속', () => {
    const { Prefs } = loadPrefsAndAnalyst();
    const res = Prefs.importChars([
        { name: '소랑', look: '1boy, white hair' },
        { name: '이안', look: '1boy, silver hair' }
    ], { roomId: 'room1', storyId: 'story_kim', activate: true });
    assert.equal(res.added, 2);
    assert.equal(Prefs.cast('room1', Prefs.get(), 'story_kim').length, 2);
    // 같은 스토리의 새 채팅방 room2에서도 자동으로 켜진다
    assert.equal(Prefs.cast('room2', Prefs.get(), 'story_kim').length, 2);
    // 다른 스토리의 방에는 안 켜진다
    assert.equal(Prefs.cast('room3', Prefs.get(), 'story_other').length, 0);
    // 같은 이름으로 다시 가져오면 중복 추가 대신 업데이트
    const res2 = Prefs.importChars([{ name: '소랑', outfit: 'black suit' }], { roomId: 'room1', storyId: 'story_kim', activate: true });
    assert.equal(res2.added, 0);
    assert.equal(res2.updated, 1);
    assert.equal(Prefs.get().characters.find(c => c.name === '소랑').look, '1boy, white hair');
    assert.equal(Prefs.get().characters.find(c => c.name === '소랑').outfit, 'black suit');
});

test('인물 매칭: 풀네임/호칭/괄호/미활성 방/대명사 폴백', () => {
    const gray = { id: 'ch_gray', name: '그레이슨 하트', aliases: ['Grayson'], look: '1boy, blonde hair, blue eyes', outfit: 'suit', uc: '' };
    const active = [gray];

    // 1) 풀네임으로 등록됐는데 AI가 이름 일부("그레이슨")나 호칭("그레이슨 씨")만 돌려준 경우
    for (const aiName of ['그레이슨', '그레이슨 씨', '그레이슨 (Grayson)', '그레이슨 하트']) {
        const st = Plan.toState({ characters: [{ id: '', name: aiName, look: '1boy, black hair', tags: 'smiling' }] }, active, { pos: '', neg: '' });
        assert.equal(st.chars[0].id, 'ch_gray', aiName);
        assert.equal(st.chars[0].source, 'saved', aiName);
        assert.match(st.chars[0].look, /blonde hair/, aiName);
    }

    // 2) 이 방에 1명만 켜져 있는데 AI가 "남자" 같은 일반 호칭으로 돌려준 경우
    const byGeneric = Plan.toState({ characters: [{ id: '', name: '남자', look: '1boy, random hair', tags: 'standing' }] }, active, { pos: '', neg: '' });
    assert.equal(byGeneric.chars[0].id, 'ch_gray');
    assert.equal(byGeneric.chars[0].source, 'saved');

    // 단, 성별이 명확히 다르면(여자) 남자로 강제 매칭하지 않는다
    const diffGender = Plan.toState({ characters: [{ id: '', name: '여자', look: '1girl, red hair', tags: 'standing' }] }, active, { pos: '', neg: '' });
    assert.equal(diffGender.chars[0].source, 'extra');

    // 3) 이 방에 안 켜져 있어도 전체 등록 인물에 이름이 있으면 자동 매칭
    const byAll = Plan.toState({ characters: [{ id: '', name: '그레이슨', look: '1boy, black hair', tags: 'sitting' }] }, [], { pos: '', neg: '' }, [gray]);
    assert.equal(byAll.chars[0].id, 'ch_gray');
    assert.equal(byAll.chars[0].source, 'saved');
});

test('AI 수정 요청(refine): 현재 프롬프트와 요청을 전달하고 수정된 JSON을 반환', async () => {
    const sent = [];
    const { Analyst } = loadPrefsAndAnalyst({
        httpSend: async req => {
            sent.push(structuredClone(req));
            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        title: '눈물 흘리는 그레이슨',
                        moment: '그레이슨이 슬픈 눈물을 흘린다',
                        scene: { composition: '2::pov, portrait, candid shot::', tags: 'indoors, dim lighting', caption: '' },
                        characters: [{ id: 'ch_gray', name: '그레이슨', look: '', tags: '1.4::crying, tears, sad expression::', caption: '', position: 'center', outfit: { mode: 'keep' } }]
                    })
                }]
            };
        }
    });
    const state = {
        title: '미소',
        scene: { tags: '2::pov, portrait, candid shot::, indoors, warm lighting', caption: '' },
        chars: [{ id: 'ch_gray', name: '그레이슨', look: '1boy, blonde hair', action: 'smiling', caption: '', position: 'center' }]
    };
    const plan = await Analyst.refine(
        { state, request: '슬픈 눈물이 나오게끔 조정해줘', characters: [{ id: 'ch_gray', name: '그레이슨', aliases: [] }], note: '', camera: 'pov' },
        { prefs: { model: V5, analyzer: { provider: 'claude', claudeModel: 'claude-sonnet-5-5', thinking: 'auto' } }, keys: { claudeKey: 'sk-ant-test' } }
    );
    assert.equal(sent.length, 1);
    assert.match(sent[0].data.messages[0].content, /슬픈 눈물이 나오게끔 조정해줘/);
    assert.match(sent[0].data.messages[0].content, /smiling/);
    assert.match(sent[0].data.system, /절대 최우선/);
    assert.equal(plan.characters[0].id, 'ch_gray');
    assert.match(plan.characters[0].tags, /tears/);
});

test('카메라 3인칭(유저 미참여) 모드: 4::bust shot, close-up, candid shot:: 적용 및 POV/pov hands 제거', () => {
    const { Analyst } = loadPrefsAndAnalyst();
    const prompt = Analyst.user({
        characters: [], note: '', context: '', paragraphs: [{ index: 0, text: '안녕' }], people: 'auto', camera: 'observer'
    });
    assert.match(prompt, /4::bust shot, close-up, candid shot::/);
    assert.match(prompt, /유저 미참여/);

    const st = {
        scene: { tags: 'pov, pov hands, bust shot, close-up, indoors, warm lighting' },
        chars: [{ name: '그레이슨', action: 'pov hands, smiling, arms crossed' }]
    };
    Plan.applyCamera(st, 'observer');
    assert.equal(st.scene.tags, '4::bust shot, close-up, candid shot::, indoors, warm lighting');
    assert.equal(st.chars[0].action, 'smiling, arms crossed');

    // 자유 모드로 전환하면 고정 구도 태그만 깔끔히 제거된다
    Plan.stripCamera(st);
    assert.equal(st.scene.tags, 'indoors, warm lighting');
});

test('기본 의상 전달 및 변경(부분 매칭 제거·전면 교체·알몸/상의탈의 충돌 방지)', () => {
    const { Analyst } = loadPrefsAndAnalyst();
    const longLook = '1.7::mature male::, '.repeat(14) + 'silver hair, yellow eyes';
    const gray = { id: 'ch_g', name: '그레이슨', aliases: [], look: longLook, outfit: '1.3::cream knit polo shirt::, open collar, navy sweater tied around shoulders', uc: '' };
    // 외형이 200자를 넘어도 기본 의상이 잘리지 않고 별도로 전달된다
    const prompt = Analyst.user({ characters: [gray], note: '', context: '', paragraphs: [{ index: 0, text: '스웨터를 벗었다' }], people: 'auto', camera: 'observer' });
    assert.match(prompt, /기본 의상=1\.3::cream knit polo shirt::/);

    // modify: 단어 일부("sweater")만 remove로 와도 해당 기본 의상 태그가 제거된다
    const mod = Plan.dress(gray, { mode: 'modify', remove: 'sweater', add: 'rolled up sleeves' });
    assert.doesNotMatch(mod, /navy sweater/);
    assert.match(mod, /cream knit polo shirt/);
    assert.match(mod, /rolled up sleeves/);

    // replace: 새 옷으로 교체 또는 add 비어 있어도 기본 의상 제거
    assert.equal(Plan.dress(gray, { mode: 'replace', add: 'black pajamas' }), `${longLook}, black pajamas`);
    assert.equal(Plan.dress(gray, { mode: 'replace', add: '' }), longLook);

    // keep이어도 행동에 nude/shirtless가 있으면 기본 의상 충돌을 제거
    assert.equal(Plan.dress(gray, { mode: 'keep' }, 'nude, lying on bed'), longLook);
    assert.doesNotMatch(Plan.dress(gray, { mode: 'keep' }, 'shirtless, wet hair'), /polo shirt|sweater/);
});

test('스토리별 스타일 프리셋 지정 및 기본 스타일 폴백', () => {
    const { Prefs } = loadPrefsAndAnalyst();
    Prefs.edit(d => {
        d.style = { pos: 'artist:base', neg: 'lowres', refs: [{ imageId: 'img_base', name: '기본화풍', mode: 'style', strength: 0.85, fidelity: 1 }] };
        d.presets.push({ id: 'ps_water', name: '수채화', pos: 'artist:kawacy, watercolor', neg: '3d', refs: [] });
        d.storyStyle.story_a = 'ps_water';
    });
    assert.deepEqual(Prefs.styleFor('story_a'), { pos: 'artist:kawacy, watercolor', neg: '3d', refs: [] });
    assert.equal(Prefs.styleFor('story_b').pos, 'artist:base');
    assert.equal(Prefs.styleFor('story_b').refs.length, 1);
    assert.equal(Prefs.styleFor('story_b').refs[0].strength, 0.85);
    // 프리셋 삭제 시 기본 스타일로 안전 폴백
    Prefs.edit(d => { d.presets = []; });
    assert.equal(Prefs.styleFor('story_a').pos, 'artist:base');
    assert.equal(Prefs.styleFor('story_a').refs.length, 1);
});

test('Precise Reference: 스타일·캐릭터 자동 수집, 인물 OFF 연동, V5/V4.5 페이로드 생성', () => {
    const styleRef = Refs.entry({ imageId: 'img_st', cacheKey: 'abc123', name: '화풍A', mode: 'style', strength: 0.8, fidelity: 0.9, source: 'style' });
    const gabriel = {
        id: 'ch_gab', name: '가브리엘', aliases: [], look: '1boy, black hair', outfit: 'jacket', uc: '',
        refs: [Refs.entry({ imageId: 'img_gab', cacheKey: 'def456', name: '가브리엘', mode: 'character', strength: 1, fidelity: 0.75, source: 'char', charId: 'ch_gab' })]
    };

    const st = Plan.toState(
        { title: '드라이브', characters: [{ id: 'ch_gab', name: '가브리엘', tags: 'driving' }], scene: { tags: 'car interior' } },
        [gabriel],
        { pos: 'artist:foo', neg: '', refs: [styleRef] }
    );
    assert.equal(st.refs.length, 2);
    assert.equal(st.refs[0].source, 'style');
    assert.equal(st.refs[1].source, 'char');
    assert.equal(st.refs[1].charId, 'ch_gab');

    // V5 요청 페이로드: multipart 파트 이름, cacheKey, secondary_strength = 1 - fidelity
    const builtV5 = Compose.build(st, V5, Nai.GEN_DEFAULTS);
    assert.equal(builtV5.refs.length, 2);
    const p5 = Nai.payload(builtV5, Nai.GEN_DEFAULTS, 777);
    assert.deepEqual(p5.parameters.director_reference_images, ['director_reference_image_0', 'director_reference_image_1']);
    assert.deepEqual(p5.parameters.director_reference_image_cache_secret_keys, ['abc123', 'def456']);
    assert.deepEqual(p5.parameters.director_reference_descriptions.map(d => d.caption.base_caption), ['style', 'character']);
    assert.deepEqual(p5.parameters.director_reference_strength_values, [0.8, 1]);
    assert.deepEqual(p5.parameters.director_reference_secondary_strength_values, [0.1, 0.25]);

    // V4.5 요청 페이로드: base64 문자열 직접 포함 & outfit 모드는 character&style로 안전 폴백
    const v45Refs = [
        { mode: 'outfit', strength: 0.65, fidelity: 1, imageBase64: 'AAAA' },
        { mode: 'style', strength: 0.5, fidelity: 0.4, imageBase64: 'BBBB' }
    ];
    const builtV45 = Compose.build(st, V45, Nai.GEN_DEFAULTS);
    const p45 = Nai.payload(builtV45, Nai.GEN_DEFAULTS, 888, v45Refs);
    assert.deepEqual(p45.parameters.director_reference_images, ['AAAA', 'BBBB']);
    assert.equal(p45.parameters.director_reference_image_cache_secret_keys, undefined);
    assert.deepEqual(p45.parameters.director_reference_descriptions.map(d => d.caption.base_caption), ['character&style', 'style']);
    assert.deepEqual(p45.parameters.director_reference_strength_values, [0.65, 0.5]);
    assert.deepEqual(p45.parameters.director_reference_secondary_strength_values, [0, 0.6]);

    // 스튜디오에서 해당 인물 슬롯을 끄면 그 인물의 캐릭터 레퍼런스도 자동 제외된다
    st.chars[0].enabled = false;
    const afterOff = Compose.build(st, V5, Nai.GEN_DEFAULTS);
    assert.equal(afterOff.refs.length, 1);
    assert.equal(afterOff.refs[0].mode, 'style');
    assert.equal(Refs.isMutedByChar(st.refs[1], st), true);

    // 최대 장수(V4.5 = 6장) 초과 시 경고 노트 발생
    st.chars[0].enabled = true;
    st.refs = Array.from({ length: 7 }, (_, i) => Refs.entry({ imageId: `img_${i}`, name: `ref${i}`, mode: 'style' }));
    const overV45 = Compose.build(st, V45, Nai.GEN_DEFAULTS);
    assert.equal(overV45.refs.length, 6);
    assert.equal(overV45.refInfo.dropped, 1);
    assert.ok(overV45.notes.some(n => /최대 6장/.test(n.text)));
});
