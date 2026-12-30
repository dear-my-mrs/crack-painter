// Refs — NovelAI Precise Reference (director_reference_*) 정규화·캔버스 전처리·활성 목록 계산.
// V5는 multipart FormData 파트로 최대 8장, V4.5는 base64 JSON으로 최대 6장을 보낸다.
// NAI 서버가 요구하는 3가지 표준 레퍼런스 해상도(1024×1536, 1536×1024, 1472×1472)로 레터박스 변환한다.
const Refs = (() => {
    'use strict';

    const ALL_MODES = Object.freeze([
        ['style', '화풍만'],
        ['character', '캐릭터만'],
        ['character&style', '캐릭터+화풍'],
        ['outfit', '의상 (V5)']
    ]);
    const VALID_MODES = new Set(ALL_MODES.map(([k]) => k));
    const MODE_LABELS = Object.freeze(Object.fromEntries(ALL_MODES));

    const maxFor = modelId => (Models.isV5(modelId) ? 8 : 6);
    const modesFor = modelId => (Models.isV5(modelId) ? ALL_MODES : ALL_MODES.filter(([k]) => k !== 'outfit'));
    const modeLabel = mode => MODE_LABELS[mode] || '캐릭터+화풍';

    const clamp2 = (v, min, max, fallback) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
    };

    function newRefId() {
        const tail = globalThis.crypto?.randomUUID ? crypto.randomUUID().slice(0, 7) : Math.random().toString(36).slice(2, 9);
        return `ref_${Date.now().toString(36)}${tail}`;
    }

    function entry(raw, defaults = {}) {
        if (!raw || typeof raw !== 'object') return null;
        const imageId = String(raw.imageId || defaults.imageId || '').trim();
        const thumb = String(raw.thumb || defaults.thumb || '').trim();
        if (!imageId && !thumb && !raw.imageBase64 && !raw.png) return null;
        const rawMode = String(raw.mode || defaults.mode || 'character&style').trim().toLowerCase();
        const mode = VALID_MODES.has(rawMode) ? rawMode : (defaults.mode || 'character&style');
        const source = ['style', 'char', 'scene'].includes(raw.source) ? raw.source : (defaults.source || 'scene');
        return {
            id: String(raw.id || newRefId()),
            imageId,
            cacheKey: String(raw.cacheKey || defaults.cacheKey || ''),
            name: String(raw.name ?? defaults.name ?? '레퍼런스').trim().slice(0, 60) || '레퍼런스',
            mode,
            strength: clamp2(raw.strength, 0.05, 1, 1),
            fidelity: clamp2(raw.fidelity, 0, 1, 1),
            enabled: raw.enabled !== false,
            source,
            charId: source === 'char' ? String(raw.charId || defaults.charId || '') : '',
            thumb
        };
    }

    function list(arr, defaults = {}, limit = 16) {
        if (!Array.isArray(arr)) return [];
        const out = [];
        for (const item of arr) {
            const e = entry(item, defaults);
            if (e) out.push(e);
            if (out.length >= limit) break;
        }
        return out;
    }

    /** 장면 초기 분석·생성 시: 스타일 기본 레퍼런스 + 등장한 등록 캐릭터별 레퍼런스를 모은다. */
    function collect(styleRefs, savedChars) {
        const out = [];
        const seen = new Set();
        const usedIds = new Set();
        const keepOrNewId = id => {
            const s = String(id || '');
            if (s && !usedIds.has(s)) { usedIds.add(s); return s; }
            const fresh = newRefId();
            usedIds.add(fresh);
            return fresh;
        };
        const push = (r, defs) => {
            const e = entry(r, defs);
            if (!e) return;
            const key = `${e.imageId || e.thumb}|${e.mode}|${e.charId}`;
            if (seen.has(key)) return;
            seen.add(key);
            out.push({ ...e, id: keepOrNewId(e.id) });
        };
        for (const r of Array.isArray(styleRefs) ? styleRefs : []) {
            push(r, { mode: 'style', source: 'style' });
        }
        for (const c of Array.isArray(savedChars) ? savedChars : []) {
            if (!c?.refs?.length) continue;
            for (const r of c.refs) {
                push(r, { mode: 'character', source: 'char', charId: c.id, name: c.name || '캐릭터' });
            }
        }
        return out;
    }

    /** 스튜디오에서 스타일이 바뀌었을 때: source==='style' 항목만 새 스타일의 레퍼런스로 교체 */
    function syncStyle(currentRefs, nextStyleRefs) {
        const kept = list(currentRefs).filter(r => r.source !== 'style');
        const usedIds = new Set(kept.map(r => r.id));
        const fresh = list(nextStyleRefs, { mode: 'style', source: 'style' }).map(r => {
            const id = r.id && !usedIds.has(r.id) ? r.id : newRefId();
            usedIds.add(id);
            return { ...r, id, source: 'style', charId: '' };
        });
        return [...fresh, ...kept];
    }

    /** 스튜디오에서 캐릭터 슬롯을 추가·교체·삭제했을 때 해당 캐릭터의 기본 레퍼런스를 동기화 */
    function syncChar(currentRefs, dropCharId, addSavedChar = null) {
        const out = list(currentRefs).filter(r => !(dropCharId && r.source === 'char' && r.charId === dropCharId));
        if (addSavedChar?.refs?.length) {
            const existingKeys = new Set(out.map(r => `${r.imageId || r.thumb}|${r.charId}`));
            const usedIds = new Set(out.map(r => r.id));
            for (const raw of addSavedChar.refs) {
                const e = entry(raw, { mode: 'character', source: 'char', charId: addSavedChar.id, name: addSavedChar.name || '캐릭터' });
                if (!e) continue;
                const k = `${e.imageId || e.thumb}|${e.charId}`;
                if (existingKeys.has(k)) continue;
                existingKeys.add(k);
                const id = e.id && !usedIds.has(e.id) ? e.id : newRefId();
                usedIds.add(id);
                out.push({ ...e, id, source: 'char', charId: addSavedChar.id });
            }
        }
        return out;
    }

    /**
     * 현재 상태에서 실제로 NAI에 전송될 유효 레퍼런스 목록.
     * 캐릭터에 연결된 레퍼런스는 해당 캐릭터 슬롯이 스튜디오에 있고 꺼져(enabled===false) 있으면 자동 제외된다.
     */
    function effective(state, modelId) {
        const all = list(state?.refs);
        const chars = Array.isArray(state?.chars) ? state.chars : [];
        const offCharIds = new Set();
        const onCharIds = new Set();
        for (const c of chars) {
            if (!c?.id) continue;
            if (c.enabled === false) offCharIds.add(c.id);
            else onCharIds.add(c.id);
        }
        const active = all.filter(r => {
            if (r.enabled === false) return false;
            if (r.source === 'char' && r.charId && offCharIds.has(r.charId) && !onCharIds.has(r.charId)) return false;
            return true;
        });
        const max = maxFor(modelId);
        const sent = active.slice(0, max);
        return { all, active, sent, max, dropped: Math.max(0, active.length - sent.length) };
    }

    /** 슬롯에 연결된 캐릭터가 현재 스튜디오에서 꺼져 있는지 확인 (UI 흐림 표시용) */
    function isMutedByChar(ref, state) {
        if (!ref || ref.source !== 'char' || !ref.charId) return false;
        const chars = Array.isArray(state?.chars) ? state.chars : [];
        const hasOn = chars.some(c => c?.id === ref.charId && c.enabled !== false);
        const hasOff = chars.some(c => c?.id === ref.charId && c.enabled === false);
        return hasOff && !hasOn;
    }

    // ── 바이너리 · 이미지 전처리 (브라우저 전용) ──────────────
    function bytesToBase64(buffer) {
        const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
        let out = '';
        const step = 0x8000;
        for (let i = 0; i < bytes.length; i += step) {
            out += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
        }
        return btoa(out);
    }

    function dataUrlToBlob(dataUrl) {
        const m = String(dataUrl || '').match(/^data:([^;,]+)?(;base64)?,(.*)$/);
        if (!m) return null;
        const mime = m[1] || 'image/png';
        const bin = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        return new Blob([arr], { type: mime });
    }

    async function sha256Hex(buffer) {
        if (!globalThis.crypto?.subtle) return '';
        const digest = await crypto.subtle.digest('SHA-256', buffer);
        return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    }

    function makeCanvas(w, h) {
        if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    async function canvasToBlob(canvas, type, quality) {
        if (canvas.convertToBlob) return canvas.convertToBlob({ type, quality });
        return new Promise(resolve => canvas.toBlob(resolve, type, quality));
    }

    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(String(r.result || ''));
            r.onerror = () => reject(r.error || new Error('썸네일 변환 실패'));
            r.readAsDataURL(blob);
        });
    }

    async function decodeImage(blob) {
        if (typeof createImageBitmap === 'function') {
            try {
                const bmp = await createImageBitmap(blob);
                return { source: bmp, width: bmp.width, height: bmp.height, cleanup: () => bmp.close?.() };
            } catch (_) { /* Image 엘리먼트 폴백 */ }
        }
        const url = URL.createObjectURL(blob);
        try {
            const img = await new Promise((resolve, reject) => {
                const el = new Image();
                el.onload = () => resolve(el);
                el.onerror = () => reject(new Error('이미지를 읽지 못했어요.'));
                el.src = url;
            });
            return {
                source: img,
                width: img.naturalWidth || img.width,
                height: img.naturalHeight || img.height,
                cleanup: () => URL.revokeObjectURL(url)
            };
        } catch (err) {
            URL.revokeObjectURL(url);
            throw err;
        }
    }

    /** 원본 이미지를 NAI 표준 레퍼런스 캔버스(1024×1536 / 1536×1024 / 1472×1472) 검은 배경 PNG로 변환 */
    async function fitCanvas(blob) {
        const decoded = await decodeImage(blob);
        try {
            const w = Math.max(1, decoded.width);
            const h = Math.max(1, decoded.height);
            const ratio = w / h;
            let cw = 1472;
            let ch = 1472;
            if (ratio < 0.85) { cw = 1024; ch = 1536; }
            else if (ratio > 1.18) { cw = 1536; ch = 1024; }

            const scale = Math.min(cw / w, ch / h);
            const nw = Math.max(1, Math.min(cw, Math.round(w * scale)));
            const nh = Math.max(1, Math.min(ch, Math.round(h * scale)));
            const canvas = makeCanvas(cw, ch);
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#000000';
            ctx.fillRect(0, 0, cw, ch);
            ctx.drawImage(decoded.source, Math.floor((cw - nw) / 2), Math.floor((ch - nh) / 2), nw, nh);
            const pngBlob = await canvasToBlob(canvas, 'image/png');
            const buf = await pngBlob.arrayBuffer();
            const cacheKey = await sha256Hex(buf);

            const tScale = Math.min(1, 96 / Math.max(w, h));
            const tw = Math.max(1, Math.round(w * tScale));
            const th = Math.max(1, Math.round(h * tScale));
            const tCanvas = makeCanvas(tw, th);
            tCanvas.getContext('2d').drawImage(decoded.source, 0, 0, tw, th);
            let thumbBlob = null;
            try { thumbBlob = await canvasToBlob(tCanvas, 'image/webp', 0.82); } catch (_) { /* webp 미지원 */ }
            if (!thumbBlob) thumbBlob = await canvasToBlob(tCanvas, 'image/png');
            const thumb = await blobToDataUrl(thumbBlob);

            return { pngBlob, buf, cacheKey, thumb, width: cw, height: ch };
        } finally {
            decoded.cleanup?.();
        }
    }

    function isImageFile(file) {
        if (!file) return false;
        if (typeof file.type === 'string' && file.type.startsWith('image/')) return true;
        return /\.(png|webp|jpe?g|jfif|bmp|gif)$/i.test(String(file.name || ''));
    }

    /** 파일/Blob 하나를 전처리해 Vault에 저장하고 레퍼런스 항목 메타데이터를 반환 */
    async function ingest(blob, opts = {}) {
        const rawName = opts.name || blob?.name || '레퍼런스';
        const cleanName = String(rawName).replace(/\.(png|webp|jpe?g|jfif|bmp|gif)$/i, '').trim().slice(0, 60) || '레퍼런스';
        const fit = await fitCanvas(blob);
        const imageId = await Vault.saveImage(fit.pngBlob);
        return entry({
            id: newRefId(),
            imageId,
            cacheKey: fit.cacheKey,
            name: cleanName,
            mode: opts.mode || 'character&style',
            strength: opts.strength ?? 1,
            fidelity: opts.fidelity ?? 1,
            enabled: true,
            source: opts.source || 'scene',
            charId: opts.charId || '',
            thumb: fit.thumb
        });
    }

    /** 여러 파일을 한꺼번에 전처리해 배열로 반환 */
    async function ingestFiles(fileList, opts = {}, maxAdd = 8) {
        const files = Array.from(fileList || []).filter(isImageFile).slice(0, maxAdd);
        const out = [];
        for (const f of files) {
            out.push(await ingest(f, { ...opts, name: opts.name || f.name }));
        }
        return out;
    }

    /** 클립보드에서 이미지 Blob 꺼내기 */
    async function readClipboardImages() {
        if (!navigator.clipboard?.read) throw new Error('이 브라우저는 클립보드 이미지 읽기를 지원하지 않아요. 파일 선택이나 드래그 앤 드롭을 써 주세요.');
        const items = await navigator.clipboard.read();
        const blobs = [];
        for (const it of items) {
            const type = it.types.find(t => t.startsWith('image/'));
            if (type) blobs.push(await it.getType(type));
        }
        return blobs;
    }

    /** NAI 요청 직전: Vault에서 전처리 PNG를 꺼내 V5(Blob+cacheKey) / V4.5(base64) 전송 데이터로 준비 */
    async function hydrateForNai(refs, multipart) {
        if (!Array.isArray(refs) || !refs.length) return [];
        const out = [];
        for (const r of refs) {
            if (!r) continue;
            if (r.png || r.imageBase64) {
                // 이미 바이너리가 준비된 객체 (단위 테스트 또는 직접 전달)
                if (multipart) {
                    const buf = r.png instanceof ArrayBuffer ? r.png : (r.png?.buffer || new Uint8Array());
                    out.push({ ...r, pngBlob: r.pngBlob || new Blob([buf], { type: 'image/png' }), cacheKey: r.cacheKey || await sha256Hex(buf) });
                } else {
                    const b64 = r.imageBase64 || (r.png ? bytesToBase64(r.png) : '');
                    if (b64) out.push({ ...r, imageBase64: b64 });
                }
                continue;
            }
            let blob = r.imageId ? await Vault.image(r.imageId).catch(() => null) : null;
            let cacheKey = r.cacheKey || '';
            if (!blob && r.thumb) {
                // 백업 복원 등으로 Vault 원본이 없을 때 썸네일로 폴백 변환
                const fallback = dataUrlToBlob(r.thumb);
                if (fallback) {
                    const fit = await fitCanvas(fallback);
                    blob = fit.pngBlob;
                    cacheKey = fit.cacheKey;
                }
            }
            if (!blob) continue;
            const buf = await blob.arrayBuffer();
            if (multipart) {
                out.push({
                    ...r,
                    pngBlob: new Blob([buf], { type: 'image/png' }),
                    cacheKey: cacheKey || await sha256Hex(buf)
                });
            } else {
                out.push({
                    ...r,
                    imageBase64: bytesToBase64(buf)
                });
            }
        }
        return out;
    }

    return {
        ALL_MODES, MODE_LABELS, maxFor, modesFor, modeLabel,
        entry, list, collect, syncStyle, syncChar, effective, isMutedByChar,
        bytesToBase64, sha256Hex, fitCanvas, isImageFile, ingest, ingestFiles, readClipboardImages, hydrateForNai
    };
})();
