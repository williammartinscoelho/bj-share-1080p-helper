// ==UserScript==
// @name         BJ-Share - Melhor 1080p (MediaInfo Helper)
// @namespace    https://bj-share.info/
// @version      3.7.0
// @description  Analisa o MediaInfo das versões 1080p (Filmes e Séries) no BJ-Share, audita filmes semeando/concluídos e automatiza trocas seguras no qBittorrent (Wanbo X5 Pro + som 2.1 + HD 4TB).
// @author       Antigravity
// @homepageURL  https://github.com/williammartinscoelho/bj-share-1080p-helper
// @updateURL    https://raw.githubusercontent.com/williammartinscoelho/bj-share-1080p-helper/main/bj-share-1080p-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/williammartinscoelho/bj-share-1080p-helper/main/bj-share-1080p-helper.user.js
// @match        https://bj-share.info/torrents.php?id=*
// @match        https://bj-share.info/torrents.php?*&id=*
// @match        https://bj-share.info/torrents.php?torrentid=*
// @match        https://bj-share.info/torrents.php?*&torrentid=*
// @match        https://bj-share.info/torrents.php?*type=seeding*
// @match        https://bj-share.info/torrents.php?*type=snatched*
// @match        https://bj-share.info/series.php?id=*
// @match        https://bj-share.info/series.php?*&id=*
// @grant        GM_xmlhttpRequest
// @connect      *
// ==/UserScript==

(function () {
    'use strict';

    // ===================== CONFIGURAÇÕES =====================
    const CONFIG = {
        AUTO_ANALYZE: false,       // mude para true se quiser analisar automaticamente ao abrir a página
        CONCURRENCY: 2,            // requisições simultâneas ao ajax.php (baixo para não sobrecarregar o site)
        DELAY_MS: 250,             // pausa entre lotes (ms)

        // Limiares de bitrate de VÍDEO (em Mbps) para projetor 1080p
        X264_LOW_MBPS: 4.5,
        X264_OK_MBPS: 5.5,
        X264_MIN_MBPS: 8.0,
        X264_SWEET_MIN: 10.0,
        X264_SWEET_MAX: 14.0,

        X265_LOW_MBPS: 3.0,
        X265_MIN_MBPS: 4.0,
        X265_SWEET_MIN: 6.0,
        X265_SWEET_MAX: 9.0,

        // Preferências extras
        PREFER_DUAL_AUDIO: true,          // prioridade máxima para Dual Áudio 1080p
        WARN_HDR_ON_SDR_PROJECTOR: true,
        CACHE_TTL_MS: 1000 * 60 * 30,     // 30 min em sessionStorage

        // Auditoria em lote (páginas Semeando / Concluídos)
        AUDIT_PAGE_DELAY_MS: 450,         // pausa entre páginas da listagem (ms)
        AUDIT_MOVIE_DELAY_MS: 1200,       // pausa educada entre filmes (ms)
        AUDIT_MIN_UPGRADE_GAIN: 15,       // ganho mínimo (pts) p/ "Vale trocar" (abaixo disso = "Upgrade leve")
        AUDIT_CACHE_TTL_MS: 1000 * 60 * 60 * 24 * 3, // 3 dias em localStorage
        AUDIT_CACHE_KEY: 'bjs_audit_cache_v2',

        // Integração qBittorrent WebUI (v2 API)
        QBIT_URL: 'http://localhost:58080',
        QBIT_DEFAULT_SAVE_PATH: 'D:\\Filmes',
        QBIT_DEFAULT_SERIES_SAVE_PATH: 'D:\\Séries',
        // Pastas específicas apenas para ADIÇÃO de novos filmes 1080p Remux (não afeta trocas)
        QBIT_REMUX_DOWNLOAD_PATH: 'C:\\Users\\Itautec\\Downloads\\Baixando Remux',
        QBIT_REMUX_SAVE_PATH: 'H:\\Filmes 1080p Remux',
    };
    // =========================================================

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    async function fetchTextWithRetry(url, { retries = 1, retryDelayMs = 2500 } = {}) {
        let lastErr = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                const res = await fetch(url, { credentials: 'same-origin' });
                if (res.ok) return await res.text();
                const isTransient = res.status === 429 || (res.status >= 500 && res.status <= 599);
                if (!isTransient || attempt >= retries) {
                    throw new Error(`HTTP ${res.status}`);
                }
                const retryAfterSec = parseInt(res.headers.get('Retry-After') || '', 10);
                const waitMs = (!Number.isNaN(retryAfterSec) && retryAfterSec > 0)
                    ? Math.min(retryAfterSec * 1000, 10000)
                    : retryDelayMs;
                await sleep(waitMs);
            } catch (err) {
                lastErr = err;
                if (attempt >= retries || (err && /^HTTP \d+$/.test(err.message))) throw err;
                await sleep(retryDelayMs);
            }
        }
        throw lastErr || new Error('Falha na requisição.');
    }

    function parseSizeToGiB(sizeText) {
        const m = sizeText.replace(',', '.').match(/([\d.]+)\s*(TiB|TB|GiB|GB|MiB|MB)/i);
        if (!m) return null;
        const val = parseFloat(m[1]);
        const unit = m[2].toUpperCase();
        if (unit === 'TIB') return val * 1024;
        if (unit === 'TB') return val * 931.32;
        if (unit === 'GIB') return val;
        if (unit === 'GB') return val / 1.07374;
        if (unit === 'MIB') return val / 1024;
        if (unit === 'MB') return val / 1073.74;
        return val;
    }

    function parseBitrateToMbps(rawLine) {
        if (!rawLine) return null;
        // Remove espaços usados como separador de milhar pelo MediaInfo (ex: "9 376 kb/s" -> "9376 kb/s")
        const cleaned = rawLine.replace(/(\d)\s+(?=\d{3}\b)/g, '$1').replace(',', '.');
        const m = cleaned.match(/([\d.]+)\s*(Mb\/s|Mbps|kb\/s|kbps)/i);
        if (!m) return null;
        const val = parseFloat(m[1]);
        const unit = m[2].toLowerCase();
        return unit.startsWith('k') ? val / 1000 : val;
    }

    function parseDurationMinutes(rawVal) {
        if (!rawVal) return null;
        let total = 0;
        let matched = false;
        const h = rawVal.match(/(\d+)\s*(?:h|hr|hrs|hora|horas)\b/i);
        if (h) { total += parseInt(h[1], 10) * 60; matched = true; }
        const m = rawVal.match(/(\d+)\s*(?:min|mn|m|minuto|minutos)\b/i);
        if (m) { total += parseInt(m[1], 10); matched = true; }
        const s = rawVal.match(/(\d+)\s*(?:s|sec|seg|segundo|segundos)\b/i);
        if (s) { total += parseInt(s[1], 10) / 60; matched = true; }
        if (!matched) {
            const colon = rawVal.match(/(\d+):(\d{2}):(\d{2})/);
            if (colon) {
                total = parseInt(colon[1], 10) * 60 + parseInt(colon[2], 10) + parseInt(colon[3], 10) / 60;
                matched = true;
            }
        }
        return matched && total > 0 ? total : null;
    }

    function isEfficientCodec(mi) {
        return !!(mi && (mi.isX265 || mi.isAV1));
    }

    function parseMediaInfo(rawText) {
        const info = {
            fileName: '',
            durationMinutes: null,
            totalDurationMinutes: null,
            episodeCount: 1,
            bitrateMinMbps: null,
            bitrateMaxMbps: null,
            codec: 'Desconhecido',
            isX265: false,
            isAV1: false,
            isX264: false,
            bitDepth: null,
            videoBitrateMbps: null,
            videoBitrateIsNominal: false,
            width: null,
            height: null,
            hdr: false,
            is3D: false,
            isImaxOrOpenMatte: false,
            imaxLabel: '',
            audioLossless: false,
            audioCount: 0,
            audioSummary: [],
        };

        if (!rawText) return info;

        // Detecta IMAX / Open Matte no nome do arquivo ou no texto do MediaInfo
        const hasOpenMatte = /open[\s._-]?matte/i.test(rawText);
        const hasImax = /\bimax\b/i.test(rawText);
        if (hasOpenMatte || hasImax) {
            info.isImaxOrOpenMatte = true;
            info.imaxLabel = hasOpenMatte ? 'Open Matte' : 'IMAX';
        }

        // Divide o MediaInfo em blocos separados por cabeçalhos padrão (aceita Video, Video #1, Vídeo, Texto, etc.)
        const sections = rawText.split(/\r?\n(?=(?:General|Geral|Video|Vídeo|Audio|Áudio|Text|Texto|Menu|Chapters|Capítulos)\b)/i);
        let overallBitrateMbps = null;
        let totalAudioBitrateMbps = 0;
        let parsedMainVideo = false;

        for (const sec of sections) {
            const headerMatch = sec.match(/^(General|Geral|Video|Vídeo|Audio|Áudio|Text|Texto|Menu|Chapters|Capítulos)/i);
            if (!headerMatch) continue;
            const type = headerMatch[1].toLowerCase();

            if (type === 'general' || type === 'geral') {
                const ob = sec.match(/^\s*(?:Overall bit rate|Taxa de bits total|Taxa de bits geral)\s*:\s*(.+)$/im);
                if (ob) overallBitrateMbps = parseBitrateToMbps(ob[1]);
                const dur = sec.match(/^\s*(?:Duration|Duração)\s*:\s*(.+)$/im);
                if (dur) info.durationMinutes = parseDurationMinutes(dur[1]);
                const fn = sec.match(/^\s*(?:Complete name|Nome completo)\s*:\s*(.+)$/im);
                if (fn) {
                    const full = fn[1].trim();
                    info.fileName = full.split(/[\\/]/).pop().trim();
                }
            }

            if (type === 'video' || type === 'vídeo') {
                // Evita que um 2º fluxo de vídeo (ex.: capa MJPEG ou camada auxiliar DV) sobrescreva o vídeo principal
                if (parsedMainVideo) {
                    if (/dolby vision|dvhe|hdr10|hdr format|formato hdr/i.test(sec)) info.hdr = true;
                    continue;
                }
                parsedMainVideo = true;

                const lines = sec.split(/\r?\n/);
                let foundFormat = '';
                let foundWritingLib = '';

                for (const line of lines) {
                    const kv = line.match(/^\s*([^:]+?)\s*:\s*(.+)\s*$/);
                    if (!kv) continue;
                    const key = kv[1].trim().toLowerCase();
                    const val = kv[2].trim();

                    if (key === 'format' || key === 'formato') foundFormat = val;
                    if (key === 'writing library' || key === 'biblioteca de codificação') foundWritingLib = val;
                    if (key === 'bit depth' || key === 'profundidade de bits') {
                        const bm = val.match(/(\d+)/);
                        if (bm) info.bitDepth = parseInt(bm[1], 10);
                    }
                    if (key === 'bit rate' || key === 'taxa de bits') {
                        const br = parseBitrateToMbps(val);
                        if (br !== null) {
                            info.videoBitrateMbps = br;
                            info.videoBitrateIsNominal = false;
                        }
                    }
                    if ((key === 'nominal bit rate' || key === 'taxa de bits nominal') && info.videoBitrateMbps === null) {
                        const br = parseBitrateToMbps(val);
                        if (br !== null) {
                            info.videoBitrateMbps = br;
                            info.videoBitrateIsNominal = true;
                        }
                    }
                    if (key === 'width' || key === 'largura') {
                        const wm = val.replace(/\s+/g, '').match(/(\d+)/);
                        if (wm) info.width = parseInt(wm[1], 10);
                    }
                    if (key === 'height' || key === 'altura') {
                        const hm = val.replace(/\s+/g, '').match(/(\d+)/);
                        if (hm) info.height = parseInt(hm[1], 10);
                    }
                    if (key === 'hdr format' || key === 'formato hdr') {
                        info.hdr = true;
                    }
                    if (key === 'multiview_count' || /frame-packing|side-by-side|top-bottom/i.test(val)) {
                        info.is3D = true;
                    }
                }

                const combined = `${foundFormat} ${foundWritingLib}`;
                if (/\bav1\b|av01/i.test(combined)) {
                    info.isAV1 = true;
                    info.codec = 'AV1';
                } else if (/hevc|h\.?265|x265/i.test(combined)) {
                    info.isX265 = true;
                    info.codec = 'x265';
                } else if (/avc|h\.?264|x264/i.test(combined)) {
                    info.isX264 = true;
                    info.codec = 'x264';
                } else if (foundFormat) {
                    info.codec = foundFormat;
                }

                if (/dolby vision|dvhe|hdr10/i.test(sec)) {
                    info.hdr = true;
                }
            }

            if (type === 'audio' || type === 'áudio') {
                info.audioCount++;
                const fmtMatch = sec.match(/^\s*(?:Format|Formato)\s*:\s*(.+)$/im);
                const commMatch = sec.match(/^\s*(?:Commercial name|Nome comercial|Format profile|Perfil do formato)\s*:\s*(.+)$/im);
                const langMatch = sec.match(/^\s*(?:Language|Idioma)\s*:\s*(.+)$/im);
                const brMatch = sec.match(/^\s*(?:Bit rate|Taxa de bits)\s*:\s*(.+)$/im);
                const compMatch = sec.match(/^\s*(?:Compression mode|Modo de compressão)\s*:\s*(.+)$/im);

                const fmt = fmtMatch ? fmtMatch[1].trim() : '?';
                const fmtCombined = `${fmt} ${commMatch ? commMatch[1] : ''}`;
                const lang = langMatch ? langMatch[1].trim().slice(0, 12) : '';
                const br = brMatch ? brMatch[1].trim() : '';
                if (br) {
                    const aMbps = parseBitrateToMbps(br);
                    if (aMbps !== null) totalAudioBitrateMbps += aMbps;
                }

                if (/truehd|dts[\s-]*hd|dts[\s-]*xll|mlp|flac|pcm/i.test(fmtCombined) || /lossless|sem perdas/i.test(compMatch?.[1] || '')) {
                    info.audioLossless = true;
                }
                info.audioSummary.push(`${lang ? lang + ' ' : ''}${fmt}${br ? ' ' + br : ''}`.trim());
            }
        }

        // Fallback: se o bloco Video não trouxe Bit rate explícito, estima a partir do Overall bit rate menos o áudio
        if (info.videoBitrateMbps === null && overallBitrateMbps !== null) {
            const est = overallBitrateMbps - totalAudioBitrateMbps;
            if (est > 0.3) {
                info.videoBitrateMbps = est;
                info.videoBitrateIsNominal = true;
            }
        }

        return info;
    }

    function scoreRelease(item, pageHasSeeding = false, isSeries = false) {
        const { tagsText, sizeGiB, seeders, isSeeding, isLeeching, audioSection, mi } = item;
        const flags = [];
        const breakdown = [];
        let score = 0;
        const addPts = (pts, label) => {
            score += pts;
            breakdown.push({ label, pts: Math.round(pts) });
        };

        const isRemux = /\bremux\b/i.test(tagsText);
        const isWebDL = /\bweb[\s._-]?dl\b/i.test(tagsText);
        const is3D = mi.is3D || /\b3d\b|half[\s-]?sbs|sbs/i.test(tagsText);
        const isHDR = mi.hdr || /\bdolby vision\b|\bhdr10\+?|\bhdr\b/i.test(tagsText);
        const isOpenMatte = /open[\s._-]?matte/i.test(tagsText) || mi.imaxLabel === 'Open Matte';
        const isImax = /\bimax\b/i.test(tagsText) || mi.imaxLabel === 'IMAX';
        const isImaxOrOpenMatte = isOpenMatte || isImax || mi.isImaxOrOpenMatte;
        const isDual = /dual/i.test(audioSection) || (mi.audioCount >= 2 && mi.audioSummary.some((a) => /portugu/i.test(a)));
        let lowBitrate = false;

        if (isSeeding) {
            flags.push({ label: '🌱 Semeando', tone: 'good' });
        } else if (isLeeching) {
            flags.push({ label: '⬇️ Baixando', tone: 'info' });
        }

        // 1. Disponibilidade (Seeders)
        // Se já houver algum torrent semeando na página, não pontua quantidade de seeders (mas mantém -100 p/ 0 seeders)
        if (seeders <= 0) {
            addPts(-100, '0 seeders');
            flags.push({ label: '💀 0 seeders', tone: 'bad' });
        } else if (pageHasSeeding) {
            addPts(0, `Seeders (${seeders}) — ignorado`);
        } else {
            const sPts = Math.min(20, 6 + Math.log2(seeders + 1) * 4);
            addPts(sPts, `Seeders (${seeders})`);
        }

        // 2. 3D
        if (is3D) {
            addPts(-60, 'Vídeo 3D');
            flags.push({ label: '⚠️ 3D', tone: 'warn' });
        }

        // 3. HDR / DV em projetor 1080p SDR
        if (isHDR && CONFIG.WARN_HDR_ON_SDR_PROJECTOR) {
            addPts(-15, 'HDR / Dolby Vision');
            flags.push({ label: '⚠️ HDR/DV', tone: 'warn' });
        }

        // 4. Bitrate de vídeo (principal critério de imagem — curva suavizada p/ WEB-DL e suporte a x265/AV1)
        const br = mi.videoBitrateMbps;
        if (br === null) {
            addPts(-15, 'Sem bitrate');
            flags.push({ label: '❓ Sem bitrate', tone: 'muted' });
        } else if (isEfficientCodec(mi)) {
            if (br < CONFIG.X265_LOW_MBPS) {
                lowBitrate = true;
                addPts(-40, `Bitrate baixo (${br.toFixed(1)} Mbps)`);
                flags.push({ label: '⚠️ Bitrate baixo', tone: 'bad' });
            } else if (br < CONFIG.X265_MIN_MBPS) {
                if (isWebDL) {
                    addPts(6, `WEB-DL aceitável (${br.toFixed(1)} Mbps)`);
                    flags.push({ label: '👌 WEB-DL OK', tone: 'muted' });
                } else {
                    addPts(-6, `Bitrate no limite (${br.toFixed(1)} Mbps)`);
                    flags.push({ label: '⚠️ No limite', tone: 'warn' });
                }
            } else if (br >= CONFIG.X265_SWEET_MIN && br <= CONFIG.X265_SWEET_MAX) {
                addPts(36, `Bitrate ideal (${br.toFixed(1)} Mbps)`);
                flags.push({ label: '✅ Bitrate ideal', tone: 'good' });
            } else if (br >= CONFIG.X265_MIN_MBPS && br < CONFIG.X265_SWEET_MIN) {
                addPts(28, `Bom bitrate (${br.toFixed(1)} Mbps)`);
                flags.push({ label: '✅ Bom bitrate', tone: 'good' });
            } else {
                addPts(28, `Bitrate alto (${br.toFixed(1)} Mbps)`);
            }

            if (mi.bitDepth === 10) {
                addPts(10, 'Profundidade 10-bit');
                flags.push({ label: '10-bit', tone: 'good' });
            } else if (mi.bitDepth === 8) {
                addPts(-4, 'Profundidade 8-bit');
                flags.push({ label: '8-bit', tone: 'muted' });
            }
        } else {
            // x264 / AVC / padrão
            if (br < CONFIG.X264_LOW_MBPS) {
                lowBitrate = true;
                addPts(-40, `Bitrate baixo (${br.toFixed(1)} Mbps)`);
                flags.push({ label: '⚠️ Bitrate baixo', tone: 'bad' });
            } else if (br < CONFIG.X264_OK_MBPS) {
                if (isWebDL) {
                    addPts(-4, `WEB-DL no limite (${br.toFixed(1)} Mbps)`);
                    flags.push({ label: '⚠️ No limite', tone: 'warn' });
                } else {
                    addPts(-18, `Bitrate fraco (${br.toFixed(1)} Mbps)`);
                    flags.push({ label: '⚠️ Bitrate fraco', tone: 'warn' });
                }
            } else if (br < CONFIG.X264_MIN_MBPS) {
                if (isWebDL) {
                    addPts(18, `WEB-DL aceitável (${br.toFixed(1)} Mbps)`);
                    flags.push({ label: '👌 WEB-DL OK', tone: 'good' });
                } else {
                    addPts(8, `Bitrate aceitável (${br.toFixed(1)} Mbps)`);
                    flags.push({ label: '👌 Aceitável', tone: 'muted' });
                }
            } else if (br >= CONFIG.X264_SWEET_MIN && br <= CONFIG.X264_SWEET_MAX) {
                addPts(36, `Bitrate ideal (${br.toFixed(1)} Mbps)`);
                flags.push({ label: '✅ Bitrate ideal', tone: 'good' });
            } else if (br >= CONFIG.X264_MIN_MBPS && br < CONFIG.X264_SWEET_MIN) {
                addPts(30, `Bom bitrate (${br.toFixed(1)} Mbps)`);
                flags.push({ label: '✅ Bom bitrate', tone: 'good' });
            } else if (br > CONFIG.X264_SWEET_MAX) {
                addPts(28, `Bitrate alto (${br.toFixed(1)} Mbps)`);
            }
        }

        // 5. Remux & áudio lossless (reduzido para evitar dupla punição excessiva com o tamanho)
        if (isRemux) {
            addPts(-14, 'Remux');
            flags.push({ label: '📦 Remux', tone: 'warn' });
        }
        if (mi.audioLossless) {
            addPts(-6, 'Áudio lossless');
            flags.push({ label: '🔊 Áudio lossless', tone: 'muted' });
        }

        // 6. Custo-benefício: Qualidade da imagem x Tamanho no HD de 4TB
        // (Não pune arquivo leve: baixo bitrate já é penalizado na regra 4)
        // Para Séries, normaliza o tamanho do pacote/episódio para equivalente de 2h de vídeo
        if (sizeGiB !== null) {
            let effGiB = sizeGiB;
            let szLabel = `Tamanho (${sizeGiB.toFixed(2)} GiB)`;
            if (isSeries) {
                const epCount = Math.max(1, mi.episodeCount || 1);
                const totalHours = (mi.totalDurationMinutes && mi.totalDurationMinutes > 0)
                    ? mi.totalDurationMinutes / 60
                    : epCount * 0.75;
                effGiB = (sizeGiB / totalHours) * 2;
                szLabel = `Tamanho (${sizeGiB.toFixed(2)} GiB${epCount > 1 ? ` • ${epCount} eps` : ''} ≈ ${effGiB.toFixed(1)} GiB/2h)`;
            }
            if (!lowBitrate && effGiB <= 10.5) {
                addPts(18, szLabel);
                flags.push({ label: '💾 Ótimo custo-benefício', tone: 'good' });
            } else if (!lowBitrate && effGiB > 10.5 && effGiB <= 13.5) {
                addPts(12, szLabel);
            } else if (effGiB > 13.5 && effGiB <= 16.5) {
                addPts(4, szLabel);
            } else if (effGiB > 16.5 && effGiB <= 20.0) {
                addPts(-8, szLabel);
            } else if (effGiB > 20.0 && effGiB <= 26.0) {
                addPts(-16, szLabel);
            } else if (effGiB > 26.0) {
                addPts(-26, szLabel);
                flags.push({ label: '🐘 Muito pesado', tone: 'warn' });
            } else {
                addPts(0, szLabel);
            }
        }

        // 7. Preferência para IMAX / Open Matte (tela cheia 16:9 no projetor!)
        if (isImaxOrOpenMatte) {
            addPts(18, isOpenMatte ? 'Open Matte' : 'IMAX');
            flags.push({ label: `🎞️ ${isOpenMatte ? 'Open Matte' : 'IMAX'}`, tone: 'good' });
        }

        // 8. Dual Áudio não altera mais o score (mantém apenas o badge quando for Dublado)
        if (!isDual) {
            flags.push({ label: /dublad/i.test(audioSection) ? '🗣️ Dublado' : '🗣️ Sem Dual', tone: 'muted' });
        }

        return { score: Math.round(score), flags, breakdown, isRemux, is3D, isHDR, isDual, isImaxOrOpenMatte, lowBitrate };
    }

    function isSeriesMoviePage(rootDoc = document) {
        return !!rootDoc.querySelector(
            'tr.season_header, table#torrent_details a[href*="series.php?id="], div.sidebar a[href*="filter_cat%5b2%5d=2"], div.sidebar a[href*="filter_cat%5B2%5D=2"]'
        );
    }

    function is1080pTagText(tagsText) {
        if (!/\b(full\s*hd|1080p)\b/i.test(tagsText)) return false;
        if (/\b(4k|2160p|720p|480p|576p)\b/i.test(tagsText)) return false;
        return true;
    }

    function collect1080pRows(rootDoc = document) {
        const rows = [];
        const isSeries = isSeriesMoviePage(rootDoc);
        const matchedTables = rootDoc.querySelectorAll('div.main_column table.torrent_table');
        const tables = matchedTables.length
            ? matchedTables
            : rootDoc.querySelectorAll('div.main_column table:not(.forum_post)');

        for (const table of tables) {
            let currentAudio = 'Torrents';
            let currentRes = '';

            const trs = table.querySelectorAll('tbody > tr');
            for (const tr of trs) {
                if (tr.classList.contains('audio_header')) {
                    currentAudio = tr.textContent.trim().replace(/\s+/g, ' ');
                    currentRes = '';
                    continue;
                }
                if (tr.classList.contains('resolution_header')) {
                    currentRes = tr.textContent.trim().replace(/\s+/g, ' ');
                    continue;
                }
                if (!tr.classList.contains('torrent_row')) continue;

                // Descarta releases da seção Legendados
                if (/legendad/i.test(currentAudio)) continue;

                const idMatch = (tr.id || '').match(/^torrent(\d+)$/);
                const groupMatch = tr.className.match(/groupid_(\d+)/);
                if (!idMatch || !groupMatch) continue;

                const tds = tr.querySelectorAll('td');
                if (tds.length < 5) continue;

                const tagsLink = tds[0].querySelector('a[onclick*="loadIfNeeded"]') || tds[0].querySelector('a:last-of-type');
                const tagsText = (tagsLink ? tagsLink.textContent : tds[0].textContent).trim().replace(/\s+/g, ' ');

                // Em Filmes usa resolution_header; em Séries (sem resolution_header) identifica 1080p pelas tags da linha
                const is1080p = isSeries ? is1080pTagText(tagsText) : /1080p|full\s*hd/i.test(currentRes);
                if (!is1080p) continue;

                const downloadLink = tds[0].querySelector('a[href*="action=download"]');
                const downloadUrl = downloadLink
                    ? downloadLink.getAttribute('href')
                    : `/torrents.php?action=download&id=${idMatch[1]}&source=details`;

                // Ignora imagens de disco (ISO, BD25, BD50, BD66, BD100, BDMV, etc.) e arquivos 3D
                if (/\b(iso|bd25|bd50|bd66|bd100|bdmv|full[\s._-]?blu-?ray|dvd5|dvd9)\b/i.test(tagsText)) continue;
                if (/\b(3d|half[\s._-]?sbs|full[\s._-]?sbs|hsbs|hou|half[\s._-]?ou|top[\s._-]?bottom|frame[\s._-]?packing)\b/i.test(tagsText)) continue;

                const sizeText = tds[1].textContent.trim();
                const sizeGiB = parseSizeToGiB(sizeText);
                const seeders = parseInt(tds[3].textContent.trim().replace(/[^\d]/g, ''), 10) || 0;
                const isFree = !!tds[0].querySelector('.free');
                const isSeeding = !!tds[0].querySelector('.torrent_label.seeding, .seeding');
                const isLeeching = !!tds[0].querySelector('.torrent_label.leeching, .leeching');

                rows.push({
                    tr,
                    tdMain: tds[0],
                    torrentId: idMatch[1],
                    groupId: groupMatch[1],
                    audioSection: currentAudio,
                    tagsText,
                    downloadUrl,
                    sizeText,
                    sizeGiB,
                    seeders,
                    isFree,
                    isSeeding,
                    isLeeching,
                });
            }
        }

        return rows;
    }

    function collectSeriesHubGroups(rootDoc = document) {
        const matchedTables = rootDoc.querySelectorAll('div.main_column table.torrent_table');
        const tables = matchedTables.length ? matchedTables : rootDoc.querySelectorAll('div.main_column table');
        if (!tables.length) return [];

        const groupsMap = new Map();
        const activeByGroupMap = new Map();

        for (const table of tables) {
            let currentSeason = 'Temporada';
            let currentGroupId = null;
            let currentGroupShort = '';
            let currentAudio = '';

            const trs = table.querySelectorAll('tbody > tr');
            for (const tr of trs) {
                if (tr.classList.contains('season_header')) {
                    const strongText = tr.querySelector('td strong')?.textContent?.trim();
                    const raw = strongText || tr.textContent.replace(/\(esconder\)|\(mostrar\)|Tamanho/gi, '').replace(/\s+/g, ' ').trim();
                    currentSeason = raw || 'Temporada';
                    currentGroupId = null;
                    currentGroupShort = '';
                    currentAudio = '';
                    continue;
                }
                if (tr.classList.contains('colhead') || tr.classList.contains('torrentdetails')) continue;

                if (!tr.classList.contains('torrent_row')) {
                    const groupLink = tr.querySelector('a[href*="torrents.php?id="]');
                    const txt = tr.textContent.replace(/\s+/g, ' ').trim();
                    if (groupLink) {
                        try {
                            const gid = new URL(groupLink.getAttribute('href'), location.origin).searchParams.get('id');
                            if (gid) {
                                currentGroupId = gid;
                                currentGroupShort = groupLink.textContent.replace(/\s+/g, ' ').trim();
                            }
                        } catch (_) { /* ignore */ }
                    }
                    if (/dual\s*[aá]udio/i.test(txt)) currentAudio = 'Dual Áudio';
                    else if (/dublad/i.test(txt)) currentAudio = 'Dublado';
                    else if (/legendad/i.test(txt)) currentAudio = 'Legendado';
                    continue;
                }

                if (!currentGroupId) continue;

                const idMatch = (tr.id || '').match(/^torrent(\d+)$/);
                if (!idMatch) continue;
                const tds = tr.querySelectorAll('td');
                if (tds.length < 5) continue;

                const torrentIdLinks = Array.from(tds[0].querySelectorAll('a[href*="torrentid="]'));
                const tagsLink =
                    torrentIdLinks.find((a) => !a.closest('span') && a.textContent.trim().length > 0) ||
                    torrentIdLinks[torrentIdLinks.length - 1] ||
                    tds[0].querySelector('a:last-of-type');
                const tagsText = (tagsLink ? tagsLink.textContent : tds[0].textContent).trim().replace(/\s+/g, ' ');
                const sizeText = tds[1].textContent.trim();
                const sizeGiB = parseSizeToGiB(sizeText);
                const isSeeding = !!tds[0].querySelector('.torrent_label.seeding, .seeding');
                const isLeeching = !!tds[0].querySelector('.torrent_label.leeching, .leeching');

                // Registra torrent ativo (semeando/baixando) da temporada ANTES dos filtros de 1080p/3D/ISO/Legendado
                if (isSeeding || isLeeching) {
                    const prevActive = activeByGroupMap.get(currentGroupId);
                    if (!prevActive || (isSeeding && !prevActive.isSeeding)) {
                        activeByGroupMap.set(currentGroupId, {
                            torrentId: idMatch[1],
                            groupId: currentGroupId,
                            tagsText,
                            sizeText,
                            sizeGiB,
                            isSeeding,
                            isLeeching,
                        });
                    }
                }

                if (/legendad/i.test(currentAudio)) continue;
                if (!is1080pTagText(tagsText)) continue;
                if (/\b(iso|bd25|bd50|bd66|bd100|bdmv|full[\s._-]?blu-?ray|dvd5|dvd9)\b/i.test(tagsText)) continue;
                if (/\b(3d|half[\s._-]?sbs|full[\s._-]?sbs|hsbs|hou|half[\s._-]?ou|top[\s._-]?bottom|frame[\s._-]?packing)\b/i.test(tagsText)) continue;

                const downloadLink = tds[0].querySelector('a[href*="action=download"]');
                const downloadUrl = downloadLink
                    ? downloadLink.getAttribute('href')
                    : `/torrents.php?action=download&id=${idMatch[1]}&source=details`;
                const seeders = parseInt(tds[3].textContent.trim().replace(/[^\d]/g, ''), 10) || 0;
                const isFree = !!tds[0].querySelector('.free');

                if (!groupsMap.has(currentGroupId)) {
                    const label = currentGroupShort && !currentSeason.toLowerCase().includes(currentGroupShort.toLowerCase())
                        ? `${currentSeason} — ${currentGroupShort}`
                        : (currentGroupShort || currentSeason);
                    groupsMap.set(currentGroupId, { groupId: currentGroupId, label, rows: [], hubActiveTorrent: null });
                }

                groupsMap.get(currentGroupId).rows.push({
                    tr,
                    tdMain: tds[0],
                    torrentId: idMatch[1],
                    groupId: currentGroupId,
                    audioSection: currentAudio || 'Dual Áudio',
                    tagsText,
                    downloadUrl,
                    sizeText,
                    sizeGiB,
                    seeders,
                    isFree,
                    isSeeding,
                    isLeeching,
                });
            }
        }

        return Array.from(groupsMap.values())
            .filter((g) => g.rows.length > 0)
            .map((g) => {
                g.hubActiveTorrent = activeByGroupMap.get(g.groupId) || null;
                return g;
            });
    }

    function findActiveTorrentOnMoviePage(rootDoc = document) {
        const rows = rootDoc.querySelectorAll('div.main_column tr.torrent_row');
        let fallbackLeeching = null;
        for (const tr of rows) {
            const isSeeding = !!tr.querySelector('.torrent_label.seeding, .seeding');
            const isLeeching = !!tr.querySelector('.torrent_label.leeching, .leeching');
            if (!isSeeding && !isLeeching) continue;
            const idMatch = (tr.id || '').match(/^torrent(\d+)$/);
            const groupMatch = tr.className.match(/groupid_(\d+)/);
            if (!idMatch) continue;
            const tds = tr.querySelectorAll('td');
            const tagsLink = tds[0] && (tds[0].querySelector('a[onclick*="loadIfNeeded"]') || tds[0].querySelector('a:last-of-type'));
            const tagsText = tds[0] ? (tagsLink ? tagsLink.textContent : tds[0].textContent).trim().replace(/\s+/g, ' ') : '';
            const sizeText = tds[1] ? tds[1].textContent.trim() : '—';
            const sizeGiB = parseSizeToGiB(sizeText);
            const info = {
                torrentId: idMatch[1],
                groupId: groupMatch ? groupMatch[1] : (new URLSearchParams(location.search).get('id') || ''),
                tagsText,
                sizeText,
                sizeGiB,
                isSeeding,
                isLeeching,
            };
            if (isSeeding) return info;
            if (!fallbackLeeching) fallbackLeeching = info;
        }
        return fallbackLeeching;
    }

    function findTorrentMetaInMovieDoc(doc, torrentId) {
        const tr = doc.querySelector(`tr#torrent${torrentId}`);
        if (!tr) {
            return { found: false, label: 'Não encontrado na página', sizeText: '—', sizeGiB: null, tagsText: '' };
        }

        let currentAudio = '';
        let currentRes = '';
        let prev = tr.previousElementSibling;
        while (prev) {
            if (!currentRes && prev.classList.contains('resolution_header')) {
                currentRes = prev.textContent.trim().replace(/\s+/g, ' ');
            }
            if (prev.classList.contains('audio_header')) {
                currentAudio = prev.textContent.trim().replace(/\s+/g, ' ');
                break;
            }
            prev = prev.previousElementSibling;
        }

        const tds = tr.querySelectorAll('td');
        const tagsLink = tds[0] && (tds[0].querySelector('a[onclick*="loadIfNeeded"]') || tds[0].querySelector('a:last-of-type'));
        const tagsText = tds[0] ? (tagsLink ? tagsLink.textContent : tds[0].textContent).trim().replace(/\s+/g, ' ') : '';
        const sizeText = tds[1] ? tds[1].textContent.trim() : '—';
        const sizeGiB = parseSizeToGiB(sizeText);

        const reasons = [];
        if (/4k|2160p|ultra\s*high/i.test(currentRes)) reasons.push('4K / 2160p');
        else if (/720p|^high\s*definition/i.test(currentRes) && !/full/i.test(currentRes)) reasons.push('720p');
        else if (/480p|576p|standard\s*definition/i.test(currentRes)) reasons.push('480p / SD');

        if (/\b(3d|half[\s._-]?sbs|full[\s._-]?sbs|hsbs|hou|half[\s._-]?ou|top[\s._-]?bottom|frame[\s._-]?packing)\b/i.test(tagsText)) {
            reasons.push('3D');
        }
        if (/\b(iso|bd25|bd50|bd66|bd100|bdmv|full[\s._-]?blu-?ray|dvd5|dvd9)\b/i.test(tagsText)) {
            reasons.push('ISO/BD');
        }
        if (/legendad/i.test(currentAudio)) {
            reasons.push('Legendado');
        }
        if (!reasons.length && currentRes) {
            reasons.push(currentRes);
        }

        return {
            found: true,
            label: reasons.join(' • ') || 'Fora do filtro',
            sizeText,
            sizeGiB,
            tagsText,
            audioSection: currentAudio,
            resolutionHeader: currentRes,
        };
    }

    function htmlElementToLines(el) {
        if (!el) return '';
        const clone = el.cloneNode(true);
        // Converte <br> e fechamentos de linha/parágrafo em quebras de linha reais antes de ler textContent
        clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
        clone.querySelectorAll('tr, p, div').forEach((block) => block.append('\n'));
        return (clone.textContent || '').replace(/\r/g, '').replace(/\u00a0/g, ' ');
    }

    function tableToMediaInfoText(tbl) {
        const lines = [];
        const sectionTables = tbl.querySelectorAll('table.mediainfo__section');
        if (sectionTables.length) {
            sectionTables.forEach((sec) => {
                const cap = sec.querySelector('caption')?.textContent?.trim();
                if (cap) lines.push(cap);
                sec.querySelectorAll('tr').forEach((tr) => {
                    const cells = tr.querySelectorAll('th, td');
                    if (cells.length >= 2) {
                        const k = cells[0].textContent.trim().replace(/:$/, '');
                        const v = cells[1].textContent.trim();
                        if (k && v) lines.push(`${k} : ${v}`);
                    }
                });
                lines.push('');
            });
            return lines.join('\n').trim();
        }
        return htmlElementToLines(tbl).trim();
    }

    function countVideoFilesInDoc(doc, torrentId) {
        const rows = doc.querySelectorAll(`#files_${torrentId} table.filelist_table tr`);
        const videos = [];
        rows.forEach((tr) => {
            const tds = tr.querySelectorAll('td');
            if (!tds.length) return;
            const txt = tds[0].textContent.trim();
            if (!/\.(mkv|mp4|avi|m2ts|ts|wmv|mov)$/i.test(txt)) return;
            if (/\bsample\b/i.test(txt)) return;
            const sizeGiB = tds[1] ? parseSizeToGiB(tds[1].textContent.trim()) : null;
            videos.push({ sizeGiB });
        });
        if (videos.length <= 1) return videos.length;
        // Se houver vídeos reais (>= ~80 MiB), ignora clipes/extras curtos na contagem de episódios
        const substantial = videos.filter((v) => v.sizeGiB === null || v.sizeGiB >= 0.08);
        return substantial.length > 0 ? substantial.length : videos.length;
    }

    function extractMediaInfoFromDoc(doc, torrentId) {
        const rawBlocks = [];
        const rawNodes = doc.querySelectorAll(`[id^="mediainfoRaw_"]`);
        rawNodes.forEach((node) => {
            const inner = node.querySelector('div') || node;
            const text = htmlElementToLines(inner).trim();
            if (text && /(?:Video|Vídeo)/i.test(text)) rawBlocks.push(text);
        });

        if (!rawBlocks.length) {
            const miTables = doc.querySelectorAll(`#mediainfo_${torrentId} table.mediainfo`);
            miTables.forEach((tbl) => {
                const text = tableToMediaInfoText(tbl);
                if (text && /(?:Video|Vídeo)/i.test(text)) rawBlocks.push(text);
            });
        }

        if (!rawBlocks.length) {
            const fallbackEl =
                doc.querySelector(`#mediainfo_${torrentId} div[style*="Courier"]`) ||
                doc.querySelector(`#mediainfo_${torrentId} pre`) ||
                doc.querySelector(`#mediainfo_${torrentId}`);
            const text = htmlElementToLines(fallbackEl).trim();
            if (text) rawBlocks.push(text);
        }

        const fileVideoCount = countVideoFilesInDoc(doc, torrentId);
        if (!rawBlocks.length) {
            const empty = parseMediaInfo('');
            empty.episodeCount = Math.max(1, fileVideoCount || 1);
            return empty;
        }

        const parsedList = rawBlocks.map((t) => parseMediaInfo(t));
        if (parsedList.length === 1 && fileVideoCount <= 1) {
            const single = parsedList[0];
            single.episodeCount = 1;
            single.totalDurationMinutes = single.durationMinutes || null;
            return single;
        }

        // Pacote de temporada: agrega bitrate médio/mín/máx e duração total de todos os episódios
        const base = Object.assign({}, parsedList[0]);
        const validBitrates = parsedList.map((p) => p.videoBitrateMbps).filter((v) => v !== null);
        const validDurs = parsedList.map((p) => p.durationMinutes).filter((v) => v !== null && v > 0);
        const epCount = Math.max(parsedList.length, fileVideoCount || 0, 1);

        base.episodeCount = epCount;
        if (validBitrates.length) {
            const sum = validBitrates.reduce((a, b) => a + b, 0);
            base.videoBitrateMbps = sum / validBitrates.length;
            base.bitrateMinMbps = Math.min(...validBitrates);
            base.bitrateMaxMbps = Math.max(...validBitrates);
        }
        if (validDurs.length) {
            const sumDur = validDurs.reduce((a, b) => a + b, 0);
            base.totalDurationMinutes = epCount > validDurs.length
                ? sumDur * (epCount / validDurs.length)
                : sumDur;
        }
        base.hdr = parsedList.some((p) => p.hdr);
        base.is3D = parsedList.some((p) => p.is3D);
        base.isImaxOrOpenMatte = parsedList.some((p) => p.isImaxOrOpenMatte);
        if (!base.imaxLabel) {
            const withImax = parsedList.find((p) => p.imaxLabel);
            if (withImax) base.imaxLabel = withImax.imaxLabel;
        }
        base.audioLossless = parsedList.some((p) => p.audioLossless);
        return base;
    }

    async function fetchMediaInfo(item) {
        const cacheKey = `bjs_mi_v4_${item.torrentId}`;
        try {
            const cached = sessionStorage.getItem(cacheKey);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (Date.now() - parsed.ts < CONFIG.CACHE_TTL_MS && parsed.mi) {
                    return parsed.mi;
                }
            }
        } catch (_) { /* ignore */ }

        const url = `/ajax.php?action=torrent_content&torrentid=${item.torrentId}&groupid=${item.groupId}`;
        const html = await fetchTextWithRetry(url, { retries: 1, retryDelayMs: 1800 });

        const doc = new DOMParser().parseFromString(html, 'text/html');
        const mi = extractMediaInfoFromDoc(doc, item.torrentId);
        try {
            sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), mi }));
        } catch (_) { /* ignore */ }
        return mi;
    }

    function injectStyles() {
        if (document.getElementById('bjs-1080p-helper-style')) return;
        const style = document.createElement('style');
        style.id = 'bjs-1080p-helper-style';
        style.textContent = `
            #bjs-helper-panel,
            #bjs-audit-panel {
                background: #1d2229;
                color: #e6edf3;
                border: 1px solid #303846;
                border-radius: 6px;
                padding: 12px 14px;
                margin: 10px 0 14px 0;
                font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
                font-size: 12.5px;
                line-height: 1.45;
            }
            #bjs-helper-panel .bjs-hdr,
            #bjs-audit-panel .bjs-hdr {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 10px;
                flex-wrap: wrap;
            }
            #bjs-helper-panel button.bjs-btn,
            #bjs-audit-panel button.bjs-btn {
                background: #238636;
                color: #fff;
                border: 1px solid rgba(255,255,255,0.12);
                border-radius: 5px;
                padding: 6px 11px;
                font-size: 12px;
                font-weight: 600;
                cursor: pointer;
                white-space: nowrap;
            }
            #bjs-helper-panel button.bjs-btn:hover,
            #bjs-audit-panel button.bjs-btn:hover { background: #2ea043; }
            #bjs-helper-panel button.bjs-btn:disabled,
            #bjs-audit-panel button.bjs-btn:disabled { opacity: 0.55; cursor: not-allowed; }
            #bjs-helper-panel .bjs-table,
            #bjs-audit-panel .bjs-table {
                width: 100%;
                border-collapse: collapse;
                margin-top: 10px;
                font-size: 12px;
            }
            #bjs-helper-panel .bjs-table th,
            #bjs-helper-panel .bjs-table td,
            #bjs-audit-panel .bjs-table th,
            #bjs-audit-panel .bjs-table td {
                padding: 5px 7px;
                border-bottom: 1px solid #2d3440;
                text-align: left;
            }
            #bjs-audit-panel .bjs-table td { vertical-align: top; }
            #bjs-helper-panel .bjs-table th,
            #bjs-audit-panel .bjs-table th { color: #9da7b3; font-weight: 600; }
            #bjs-helper-panel a.bjs-jump { color: #58a6ff; text-decoration: none; cursor: pointer; }
            #bjs-helper-panel a.bjs-jump:hover { text-decoration: underline; }
            #bjs-helper-panel a.bjs-dl-btn,
            #bjs-audit-panel a.bjs-dl-btn {
                display: inline-block;
                background: #1f6feb;
                color: #fff;
                text-decoration: none;
                padding: 3px 8px;
                border-radius: 4px;
                font-size: 11px;
                font-weight: 600;
                white-space: nowrap;
            }
            #bjs-helper-panel a.bjs-dl-btn:hover,
            #bjs-audit-panel a.bjs-dl-btn:hover { background: #388bfd; text-decoration: none; }
            .bjs-table-badges {
                display: flex;
                flex-wrap: wrap;
                gap: 4px;
            }
            .bjs-badge {
                display: inline-block;
                padding: 1px 6px;
                border-radius: 4px;
                font-size: 11px;
                font-weight: 600;
                background: #2d3440;
                color: #d0d7de;
                white-space: nowrap;
            }
            .bjs-badge.good { background: rgba(46, 160, 67, 0.24); color: #7ee787; border: 1px solid rgba(46,160,67,0.45); }
            .bjs-badge.warn { background: rgba(210, 153, 34, 0.22); color: #f2cc60; border: 1px solid rgba(210,153,34,0.45); }
            .bjs-badge.bad  { background: rgba(248, 81, 73, 0.20); color: #ffa198; border: 1px solid rgba(248,81,73,0.45); }
            .bjs-badge.info { background: rgba(56, 139, 253, 0.20); color: #79c0ff; border: 1px solid rgba(56,139,253,0.45); }
            .bjs-badge.muted { background: #2d3440; color: #9da7b3; border: 1px solid #3c4657; }
            .bjs-codec-x265 {
                color: #3fb950;
                font-weight: 700;
            }
            .bjs-br { font-weight: 600; }
            .bjs-br.ideal { color: #3fb950; font-weight: 700; }
            .bjs-br.good  { color: #7ee787; }
            .bjs-br.ok    { color: #a3d977; }
            .bjs-br.warn  { color: #f2cc60; }
            .bjs-br.bad   { color: #ffa198; }
            .bjs-br.high  { color: #a5d6ff; }
            .bjs-br.muted { color: #9da7b3; font-weight: 400; }
            .bjs-score-wrap {
                position: relative;
                display: inline-block;
                cursor: help;
                border-bottom: 1px dotted #6e7681;
            }
            .bjs-score-wrap .bjs-tooltip {
                display: none;
                position: absolute;
                bottom: calc(100% + 6px);
                left: 50%;
                transform: translateX(-50%);
                min-width: 210px;
                background: #161b22;
                color: #e6edf3;
                border: 1px solid #3c4657;
                border-radius: 6px;
                padding: 8px 10px;
                font-size: 11.5px;
                line-height: 1.45;
                box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
                z-index: 99999;
                white-space: nowrap;
                pointer-events: none;
            }
            .bjs-score-wrap:hover .bjs-tooltip { display: block; }
            .bjs-tip-row {
                display: flex;
                justify-content: space-between;
                gap: 14px;
            }
            .bjs-tip-pos { color: #7ee787; font-weight: 600; }
            .bjs-tip-neg { color: #ffa198; font-weight: 600; }
            .bjs-tip-zero { color: #9da7b3; font-weight: 500; }
            .bjs-tip-total {
                margin-top: 5px;
                padding-top: 4px;
                border-top: 1px solid #303846;
                font-weight: 700;
            }
            tr.bjs-row-best { outline: 2px solid #2ea043; background: rgba(46, 160, 67, 0.10) !important; }

            /* ===== Painel de Auditoria em Lote (Semeando / Concluídos) ===== */
            #bjs-audit-panel .bjs-actions {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
            }
            #bjs-audit-panel button.bjs-btn.secondary { background: #303846; }
            #bjs-audit-panel button.bjs-btn.secondary:hover { background: #3c4657; }
            #bjs-audit-panel button.bjs-btn.warn { background: #9e6a03; }
            #bjs-audit-panel button.bjs-btn.warn:hover { background: #bb8009; }
            #bjs-audit-panel button.bjs-btn.danger { background: #6e2022; }
            #bjs-audit-panel button.bjs-btn.danger:hover { background: #8e2729; }
            .bjs-progress-wrap {
                margin-top: 10px;
                display: none;
            }
            .bjs-progress-bar-bg {
                width: 100%;
                height: 8px;
                background: #161b22;
                border-radius: 999px;
                overflow: hidden;
                border: 1px solid #303846;
            }
            .bjs-progress-bar-fill {
                height: 100%;
                width: 0%;
                background: #2ea043;
                transition: width 0.25s ease;
            }
            .bjs-progress-text {
                margin-top: 4px;
                font-size: 11.5px;
                color: #9da7b3;
                display: flex;
                justify-content: space-between;
                gap: 10px;
                flex-wrap: wrap;
            }
            .bjs-filters {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
                margin-top: 10px;
            }
            .bjs-pill {
                background: #262c36;
                color: #c9d1d9;
                border: 1px solid #363f4e;
                border-radius: 999px;
                padding: 3px 10px;
                font-size: 11.5px;
                font-weight: 600;
                cursor: pointer;
                white-space: nowrap;
            }
            .bjs-pill:hover { background: #303846; }
            .bjs-pill.active {
                background: #1f6feb;
                border-color: #388bfd;
                color: #fff;
            }
            .bjs-hd-summary {
                margin-left: auto;
                font-size: 12px;
                font-weight: 700;
                padding: 3px 9px;
                border-radius: 5px;
                background: #161b22;
                border: 1px solid #303846;
            }
            .bjs-hd-save { color: #7ee787; }
            .bjs-hd-cost { color: #f2cc60; }
            #bjs-audit-panel a.bjs-movie-link { color: #58a6ff; text-decoration: none; font-weight: 600; }
            #bjs-audit-panel a.bjs-movie-link:hover { text-decoration: underline; }
            .bjs-copy-btn {
                background: transparent;
                border: 1px solid #3c4657;
                color: #9da7b3;
                border-radius: 4px;
                padding: 0 4px;
                font-size: 10.5px;
                cursor: pointer;
                margin-left: 4px;
            }
            .bjs-copy-btn:hover { color: #fff; border-color: #6e7681; }
            .bjs-cell-sub { color: #9da7b3; font-size: 11px; margin-top: 2px; }
            .bjs-audit-actions-cell { display: flex; gap: 4px; align-items: center; }
            .bjs-icon-link {
                display: inline-block;
                padding: 2px 6px;
                border-radius: 4px;
                background: #303846;
                color: #d0d7de;
                text-decoration: none;
                font-size: 11px;
            }
            .bjs-icon-link:hover { background: #3c4657; text-decoration: none; }
            .bjs-swap-btn {
                display: inline-block;
                background: #238636;
                color: #fff;
                border: 1px solid rgba(255,255,255,0.12);
                padding: 3px 8px;
                border-radius: 4px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                white-space: nowrap;
            }
            .bjs-swap-btn:hover { background: #2ea043; }
            .bjs-swap-btn:disabled { opacity: 0.55; cursor: wait; }
            .bjs-swap-btn.save { background: #238636; }
            .bjs-swap-btn.save:hover { background: #2ea043; }
            .bjs-swap-btn.cost { background: #9e6a03; }
            .bjs-swap-btn.cost:hover { background: #bb8009; }
            .bjs-swap-btn.neutral { background: #303846; }
            .bjs-swap-btn.neutral:hover { background: #3c4657; }
            .bjs-qbit-status {
                font-size: 11.5px;
                font-weight: 600;
                padding: 2px 8px;
                border-radius: 999px;
                background: #161b22;
                border: 1px solid #303846;
                margin-left: 6px;
                white-space: nowrap;
            }
            .bjs-qbit-status.ok { color: #7ee787; border-color: rgba(46,160,67,0.5); }
            .bjs-qbit-status.err { color: #ffa198; border-color: rgba(248,81,73,0.5); }
            .bjs-chk-cell { width: 24px; text-align: center !important; }
            .bjs-row-chk, #bjs-select-all { cursor: pointer; accent-color: #2ea043; }

            /* ===== Modal de Confirmação de Troca no qBittorrent ===== */
            #bjs-swap-modal-backdrop {
                position: fixed;
                inset: 0;
                background: rgba(0, 0, 0, 0.72);
                z-index: 999999;
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 16px;
                font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
            }
            #bjs-swap-modal {
                background: #1d2229;
                color: #e6edf3;
                border: 1px solid #3c4657;
                border-radius: 8px;
                max-width: 620px;
                width: 100%;
                padding: 18px 20px;
                box-shadow: 0 12px 36px rgba(0, 0, 0, 0.65);
                font-size: 13px;
                line-height: 1.5;
            }
            #bjs-swap-modal h3 {
                margin: 0 0 6px 0;
                font-size: 16px;
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
            }
            .bjs-modal-batch {
                font-size: 11.5px;
                padding: 2px 8px;
                border-radius: 999px;
                background: #303846;
                color: #c9d1d9;
            }
            .bjs-modal-box {
                border-radius: 6px;
                padding: 10px 12px;
                margin-top: 10px;
                font-size: 12.2px;
                word-break: break-word;
            }
            .bjs-modal-box.rem {
                background: rgba(248, 81, 73, 0.12);
                border: 1px solid rgba(248, 81, 73, 0.45);
            }
            .bjs-modal-box.add {
                background: rgba(46, 160, 67, 0.14);
                border: 1px solid rgba(46, 160, 67, 0.5);
            }
            .bjs-modal-del-warn {
                display: flex;
                align-items: flex-start;
                gap: 8px;
                margin-top: 12px;
                padding: 9px 11px;
                border-radius: 6px;
                background: rgba(210, 153, 34, 0.14);
                border: 1px solid rgba(210, 153, 34, 0.55);
                color: #f2cc60;
                font-size: 12.2px;
                cursor: pointer;
                user-select: none;
            }
            .bjs-modal-del-warn input { margin-top: 3px; accent-color: #d29922; cursor: pointer; }
            .bjs-modal-actions {
                display: flex;
                justify-content: flex-end;
                gap: 8px;
                margin-top: 16px;
                flex-wrap: wrap;
            }
            #bjs-swap-modal button.bjs-mbtn {
                border: 1px solid rgba(255,255,255,0.12);
                border-radius: 5px;
                padding: 7px 14px;
                font-size: 12.5px;
                font-weight: 600;
                cursor: pointer;
                color: #fff;
            }
            #bjs-swap-modal button.bjs-mbtn.confirm { background: #238636; }
            #bjs-swap-modal button.bjs-mbtn.confirm:hover { background: #2ea043; }
            #bjs-swap-modal button.bjs-mbtn.skip { background: #9e6a03; }
            #bjs-swap-modal button.bjs-mbtn.skip:hover { background: #bb8009; }
            #bjs-swap-modal button.bjs-mbtn.cancel { background: #303846; }
            #bjs-swap-modal button.bjs-mbtn.cancel:hover { background: #3c4657; }
            .bjs-series-toolbar {
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
                margin-top: 10px;
            }
            .bjs-season-block {
                margin-top: 12px;
            }
            .bjs-season-title {
                background: #161b22;
                border: 1px solid #303846;
                border-radius: 5px;
                padding: 5px 9px;
                font-weight: 700;
                font-size: 12.2px;
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 8px;
                flex-wrap: wrap;
            }
            .bjs-qbit-add-btn {
                display: inline-block;
                background: #238636;
                color: #fff;
                border: 1px solid rgba(255,255,255,0.12);
                padding: 2px 8px;
                border-radius: 4px;
                font-size: 11px;
                font-weight: 600;
                cursor: pointer;
                white-space: nowrap;
            }
            .bjs-qbit-add-btn:hover { background: #2ea043; }
            .bjs-qbit-add-btn:disabled { opacity: 0.7; cursor: wait; }
            .bjs-qbit-add-btn.added {
                background: rgba(46, 160, 67, 0.22);
                color: #7ee787;
                border-color: rgba(46, 160, 67, 0.5);
                cursor: default;
                opacity: 1;
            }
            .bjs-qbit-add-btn.downloading {
                background: rgba(56, 139, 253, 0.20);
                color: #79c0ff;
                border-color: rgba(56, 139, 253, 0.5);
                cursor: default;
                opacity: 1;
            }
            .bjs-qbit-path-bar {
                margin-top: 8px;
                display: flex;
                align-items: center;
                gap: 6px;
                flex-wrap: wrap;
                font-size: 11.5px;
                color: #9da7b3;
            }
            .bjs-qbit-path-input {
                background: #161b22;
                color: #e6edf3;
                border: 1px solid #3c4657;
                border-radius: 4px;
                padding: 3px 7px;
                font-size: 11.5px;
                min-width: 220px;
            }
        `;
        document.head.appendChild(style);
    }

    function extractSourceLabel(tagsText) {
        if (/\bweb[\s._-]?dl\b/i.test(tagsText)) return 'WEB-DL';
        if (/\bweb[\s._-]?rip\b/i.test(tagsText)) return 'WEBRip';
        if (/\bremux\b/i.test(tagsText)) return 'Blu-ray Remux';
        if (/\bblu[\s._-]?ray\b/i.test(tagsText)) return 'Blu-ray';
        if (/\bbrrip\b/i.test(tagsText)) return 'BRRip';
        if (/\bbdrip\b/i.test(tagsText)) return 'BDRip';
        if (/\bhdtv\b/i.test(tagsText)) return 'HDTV';
        if (/\bdvdrip\b/i.test(tagsText)) return 'DVDRip';
        if (/\bcam|ts|telesync|hdcam\b/i.test(tagsText)) return 'CAM/TS';
        return '—';
    }

    function getBitrateClass(mi) {
        const br = mi.videoBitrateMbps;
        if (br === null) return 'muted';
        if (isEfficientCodec(mi)) {
            if (br < CONFIG.X265_LOW_MBPS) return 'bad';
            if (br < CONFIG.X265_MIN_MBPS) return 'warn';
            if (br < CONFIG.X265_SWEET_MIN) return 'good';
            if (br <= CONFIG.X265_SWEET_MAX) return 'ideal';
            return 'high';
        }
        if (br < CONFIG.X264_LOW_MBPS) return 'bad';
        if (br < CONFIG.X264_OK_MBPS) return 'warn';
        if (br < CONFIG.X264_MIN_MBPS) return 'ok';
        if (br < CONFIG.X264_SWEET_MIN) return 'good';
        if (br <= CONFIG.X264_SWEET_MAX) return 'ideal';
        return 'high';
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function hasAnySeedingOnPage(rootDoc = document) {
        return !!rootDoc.querySelector('div.main_column tr.torrent_row .torrent_label.seeding, div.main_column tr.torrent_row .seeding');
    }

    function pickBestRelease(results) {
        // Ordena por pontuação (maior primeiro); desempata por menor tamanho
        results.sort((a, b) => (b.eval.score - a.eval.score) || ((a.sizeGiB || 999) - (b.sizeGiB || 999)));
        return (
            (CONFIG.PREFER_DUAL_AUDIO && results.find((r) => r.eval.isDual && r.seeders > 0 && !r.eval.is3D && !r.eval.lowBitrate)) ||
            (CONFIG.PREFER_DUAL_AUDIO && results.find((r) => r.eval.isDual && r.seeders > 0 && !r.eval.is3D)) ||
            results.find((r) => r.seeders > 0 && !r.eval.is3D && !r.eval.lowBitrate) ||
            results.find((r) => r.seeders > 0 && !r.eval.is3D) ||
            results[0] ||
            null
        );
    }

    function buildCodecBitrateHtml(mi) {
        const br = mi.videoBitrateMbps !== null ? `${mi.videoBitrateMbps.toFixed(1)} Mbps` : '?';
        const brClass = getBitrateClass(mi);
        const rangeTitle = (mi.episodeCount > 1 && mi.bitrateMinMbps != null && mi.bitrateMaxMbps != null)
            ? ` title="Média de ${mi.episodeCount} eps (mín. ${mi.bitrateMinMbps.toFixed(1)} / máx. ${mi.bitrateMaxMbps.toFixed(1)} Mbps)"`
            : '';
        const brHtml = `<span class="bjs-br ${brClass}"${rangeTitle}>${br}</span>`;
        const codecHtml = isEfficientCodec(mi)
            ? `<span class="bjs-codec-x265">${escapeHtml(mi.isAV1 ? 'AV1' : 'x265')}</span>`
            : escapeHtml(mi.codec || '?');
        return `${codecHtml} • ${brHtml}`;
    }

    function buildScoreTooltipHtml(score, breakdown) {
        const tipRows = (breakdown || [])
            .map((b) => {
                const cls = b.pts > 0 ? 'bjs-tip-pos' : b.pts < 0 ? 'bjs-tip-neg' : 'bjs-tip-zero';
                const sign = b.pts > 0 ? '+' : '';
                return `<div class="bjs-tip-row"><span>${escapeHtml(b.label)}</span><span class="${cls}">${sign}${b.pts}</span></div>`;
            })
            .join('');
        return `
            <span class="bjs-score-wrap">
                <strong>${score}</strong>
                <div class="bjs-tooltip">
                    ${tipRows}
                    <div class="bjs-tip-row bjs-tip-total"><span>Total</span><span>${score}</span></div>
                </div>
            </span>`;
    }

    function formatGiBDiff(diff) {
        if (diff === null || Number.isNaN(diff)) return { text: '—', cls: '' };
        const rounded = Math.round(diff * 10) / 10;
        const formatted = Math.abs(rounded).toFixed(1).replace('.', ',');
        if (rounded < -0.05) return { text: `-${formatted} GiB`, cls: 'bjs-hd-save' };
        if (rounded > 0.05) return { text: `+${formatted} GiB`, cls: 'bjs-hd-cost' };
        return { text: '0,0 GiB', cls: '' };
    }

    function buildPanel(rows, isSeries = false) {
        injectStyles();
        const mainCol = document.querySelector('div.main_column');
        if (!mainCol) return null;

        const seedingNote = hasAnySeedingOnPage()
            ? ' • <span style="color:#7ee787;">🌱 Semeando na página (bônus de seeders desativado)</span>'
            : '';
        const heading = isSeries
            ? '🎬 Analisador 1080p — Série (Wanbo X5 Pro + Som 2.1 + HD 4TB)'
            : '🎬 Analisador 1080p (Wanbo X5 Pro + Som 2.1 + HD 4TB)';

        const panel = document.createElement('div');
        panel.id = 'bjs-helper-panel';
        panel.innerHTML = `
            <div class="bjs-hdr">
                <div>
                    <strong>${heading}</strong>
                    <span style="color:#9da7b3;margin-left:6px;">${rows.length} versão(ões) Full HD encontrada(s)${seedingNote}</span>
                </div>
                <button class="bjs-btn" id="bjs-run-btn">🔍 Analisar MediaInfo</button>
            </div>
            <div id="bjs-helper-out"></div>
        `;

        const firstTable = mainCol.querySelector('table');
        mainCol.insertBefore(panel, firstTable || mainCol.firstChild);
        return panel;
    }

    function getQbitPathStorageKey(isSeries) {
        return isSeries ? 'bjs_qbit_path_series' : 'bjs_qbit_path_movie';
    }

    function getSavedQbitPath(isSeries) {
        const fallback = isSeries ? CONFIG.QBIT_DEFAULT_SERIES_SAVE_PATH : CONFIG.QBIT_DEFAULT_SAVE_PATH;
        try {
            const val = localStorage.getItem(getQbitPathStorageKey(isSeries));
            return val !== null ? val : fallback;
        } catch (_) {
            return fallback;
        }
    }

    function setSavedQbitPath(isSeries, val) {
        try {
            localStorage.setItem(getQbitPathStorageKey(isSeries), val);
        } catch (_) { /* ignore */ }
    }

    function normalizeQbitUrl(val) {
        let clean = String(val || '').trim().replace(/\/+$/, '');
        if (!clean) return '';
        if (!/^https?:\/\//i.test(clean)) clean = `http://${clean}`;
        return clean;
    }

    function getSavedQbitUrl() {
        try {
            const val = normalizeQbitUrl(localStorage.getItem('bjs_qbit_url'));
            return val || normalizeQbitUrl(CONFIG.QBIT_URL);
        } catch (_) {
            return normalizeQbitUrl(CONFIG.QBIT_URL);
        }
    }

    function setSavedQbitUrl(val) {
        const clean = normalizeQbitUrl(val);
        try {
            if (clean) localStorage.setItem('bjs_qbit_url', clean);
            else localStorage.removeItem('bjs_qbit_url');
        } catch (_) { /* ignore */ }
    }

    function buildQbitUrlFieldHtml() {
        const urlVal = getSavedQbitUrl();
        return `
            <label>🔌 qBit:</label>
            <input type="text" class="bjs-qbit-path-input bjs-qbit-url-input" value="${escapeHtml(urlVal)}" placeholder="${escapeHtml(CONFIG.QBIT_URL)}" title="Endereço da Interface Web do qBittorrent salvo apenas neste navegador (não é sobrescrito por atualizações do GitHub)">
        `;
    }

    function wireQbitUrlInput(container) {
        container.querySelectorAll('.bjs-qbit-url-input').forEach((input) => {
            input.addEventListener('input', () => setSavedQbitUrl(input.value));
            input.addEventListener('blur', () => {
                const saved = getSavedQbitUrl();
                input.value = saved;
            });
        });
    }

    function buildQbitPathBarHtml(isSeries, includePath = true) {
        const pathHtml = includePath
            ? `<label for="bjs-qbit-path-input">📁 Pasta qBit:</label>
               <input type="text" id="bjs-qbit-path-input" class="bjs-qbit-path-input" value="${escapeHtml(getSavedQbitPath(isSeries))}" placeholder="Padrão do qBittorrent (se vazio)">`
            : '';
        return `
            <div class="bjs-qbit-path-bar">
                ${pathHtml}
                ${buildQbitUrlFieldHtml()}
            </div>
        `;
    }

    function wireQbitPathInput(container, isSeries) {
        const input = container.querySelector('#bjs-qbit-path-input');
        if (input) input.addEventListener('input', () => setSavedQbitPath(isSeries, input.value));
        wireQbitUrlInput(container);
    }

    function buildQbitTags({ codec, source, resolution = '1080p' } = {}) {
        const tags = [];
        const c = String(codec || '').trim();
        if (c && !/^(desconhecido|\?|—|-)$/i.test(c)) tags.push(c);

        let s = String(source || '').trim();
        if (/^blu[\s._-]?ray\s+remux$/i.test(s)) s = 'Remux';
        if (s && !/^(desconhecido|\?|—|-)$/i.test(s)) tags.push(s);

        const r = String(resolution || '').trim();
        if (r && !/^(desconhecido|\?|—|-)$/i.test(r)) tags.push(r);

        return [...new Set(tags)].join(',');
    }

    async function sendTorrentToQbit(torrentId, downloadUrl, savePath, downloadPath = '', tags = '') {
        const fullUrl = new URL(downloadUrl, location.origin).href;
        const res = await fetch(fullUrl, { credentials: 'same-origin' });
        if (!res.ok) {
            throw new Error(`Falha ao baixar o .torrent do BJ-Share (HTTP ${res.status}).`);
        }
        const buf = await res.arrayBuffer();
        await qbitAddTorrentBlob(buf, `bjshare-${torrentId}.torrent`, (savePath || '').trim(), '', (downloadPath || '').trim(), tags);
    }

    function wireAddToQbitButtons(container, isSeries, addedSet) {
        container.querySelectorAll('.bjs-qbit-add-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                if (btn.disabled) return;
                const tid = btn.dataset.tid;
                if (!tid || addedSet.has(tid)) return;
                btn.disabled = true;
                btn.textContent = '⏳...';
                const pathInput = container.querySelector('#bjs-qbit-path-input');
                const isRemuxMovie = !isSeries && btn.dataset.remux === '1';
                const savePath = isRemuxMovie
                    ? CONFIG.QBIT_REMUX_SAVE_PATH
                    : (pathInput ? pathInput.value : getSavedQbitPath(isSeries));
                const downloadPath = isRemuxMovie ? CONFIG.QBIT_REMUX_DOWNLOAD_PATH : '';
                const tags = btn.dataset.tags || '';
                try {
                    await sendTorrentToQbit(tid, btn.dataset.dl, savePath, downloadPath, tags);
                    addedSet.add(tid);
                    btn.textContent = '✅ No qBit';
                    btn.classList.add('added');
                    btn.disabled = true;
                } catch (err) {
                    if (err && err.code === 'ALREADY_EXISTS') {
                        addedSet.add(tid);
                        btn.textContent = '✅ Já no qBit';
                        btn.classList.add('added');
                        btn.disabled = true;
                        btn.title = err.message;
                        alert(`ℹ️ ${err.message}`);
                    } else {
                        alert(`❌ Erro ao enviar para o qBittorrent:\n\n${err.message}`);
                        btn.textContent = '➕ qBit';
                        btn.disabled = false;
                    }
                }
            });
        });
    }

    function getPageCleanTitle() {
        const rawTitle = (document.title || '').split('::')[0].trim();
        const yearMatch = rawTitle.match(/\[(\d{4})\]/);
        const year = yearMatch ? yearMatch[1] : '';
        const title = rawTitle.replace(/\s+por\s+.+$/i, '').trim() || rawTitle;
        return { title, year };
    }

    function extractSeasonNumber(text) {
        const s = String(text || '');
        const m = s.match(/\bs\s*0*(\d{1,2})(?:e\d+)?\b/i)
            || s.match(/\b(?:season|temporada)\s*0*(\d{1,2})\b/i)
            || s.match(/\b0*(\d{1,2})[aª°]?\s*temporada\b/i);
        return m ? parseInt(m[1], 10) : null;
    }

    function buildSwapEntryForRow(targetRow, activeRow, groupLabel = '', isSeries = false) {
        const { title: baseTitle, year } = getPageCleanTitle();
        const current = (activeRow && activeRow.mi)
            ? compactRelease(activeRow, false)
            : {
                torrentId: activeRow.torrentId,
                source: extractSourceLabel(activeRow.tagsText || ''),
                sizeText: activeRow.sizeText || '—',
                sizeGiB: activeRow.sizeGiB ?? null,
                codec: '—',
                isX265: false,
                videoBitrateMbps: null,
                seeders: activeRow.seeders ?? null,
                score: null,
                breakdown: [],
                flags: [],
                fileName: '',
            };
        const seasonNum = isSeries
            ? (extractSeasonNumber(groupLabel) || extractSeasonNumber(activeRow?.tagsText) || extractSeasonNumber(targetRow?.tagsText) || extractSeasonNumber(baseTitle))
            : null;
        return {
            groupId: targetRow.groupId,
            title: groupLabel ? `${baseTitle} — ${groupLabel}` : baseTitle,
            year,
            isSeries: !!isSeries,
            seasonNum,
            current,
            best: compactRelease(targetRow, true),
        };
    }

    function wireIndividualSwapButtons(container, resolveSwapContext, onSwapped) {
        container.querySelectorAll('.bjs-ind-swap-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                if (btn.disabled) return;
                const tid = btn.dataset.tid;
                const gid = btn.dataset.gid;
                const ctx = resolveSwapContext(tid, gid);
                if (!ctx || !ctx.targetRow || !ctx.activeRow) return;

                const origLabel = btn.textContent;
                btn.disabled = true;
                btn.textContent = '⏳...';
                try {
                    const qbitTorrents = await qbitGetTorrents();
                    const entry = buildSwapEntryForRow(ctx.targetRow, ctx.activeRow, ctx.groupLabel || '', !!ctx.isSeries);
                    const res = await swapEntryInQbit(entry, qbitTorrents, { index: 1, total: 1 });
                    if (res === 'swapped') {
                        onSwapped(ctx.targetRow, ctx.activeRow, gid);
                    } else {
                        btn.textContent = origLabel;
                        btn.disabled = false;
                    }
                } catch (err) {
                    alert(`❌ Erro na troca:\n\n${err.message}`);
                    btn.textContent = origLabel;
                    btn.disabled = false;
                }
            });
        });
    }

    function renderSingleRowHtml(r, firstColHtml, isSeries, addedSet = null, activeRow = null, swappedSet = null) {
        const source = extractSourceLabel(r.tagsText);
        const badgesHtml = r.eval.flags.length
            ? `<div class="bjs-table-badges">${r.eval.flags.map((f) => `<span class="bjs-badge ${f.tone || ''}">${escapeHtml(f.label)}</span>`).join('')}</div>`
            : '—';
        const sizeCell = (isSeries && r.mi.episodeCount > 1 && r.sizeGiB != null)
            ? `${escapeHtml(r.sizeText)}<div class="bjs-cell-sub">${r.mi.episodeCount} eps • ${(r.sizeGiB / r.mi.episodeCount).toFixed(2).replace('.', ',')} GiB/ep</div>`
            : escapeHtml(r.sizeText);
        const isAdded = addedSet && addedSet.has(r.torrentId);
        const isSwapped = swappedSet && swappedSet.has(r.torrentId);
        let qbitBtnHtml;
        if (r.isSeeding) {
            qbitBtnHtml = `<button class="bjs-qbit-add-btn added" disabled title="Você já está semeando este torrent">🌱 Semeando</button>`;
        } else if (r.isLeeching) {
            qbitBtnHtml = `<button class="bjs-qbit-add-btn downloading" disabled title="Você já está baixando este torrent">⬇️ Baixando</button>`;
        } else if (isSwapped) {
            qbitBtnHtml = `<button class="bjs-qbit-add-btn added" disabled title="Troca concluída no qBittorrent">✅ Trocado</button>`;
        } else if (isAdded) {
            qbitBtnHtml = `<button class="bjs-qbit-add-btn added" disabled title="Já adicionado no qBittorrent nesta sessão">✅ No qBit</button>`;
        } else if (activeRow) {
            const diff = (r.sizeGiB != null && activeRow.sizeGiB != null) ? (r.sizeGiB - activeRow.sizeGiB) : null;
            let variantClass = 'neutral';
            let label = '🔄 Trocar';
            if (diff !== null) {
                const fmt = formatGiBDiff(diff);
                if (diff < -0.05) variantClass = 'save';
                else if (diff > 0.05) variantClass = 'cost';
                label = `🔄 Trocar (${fmt.text})`;
            }
            qbitBtnHtml = `<button class="bjs-swap-btn bjs-ind-swap-btn ${variantClass}" data-tid="${r.torrentId}" data-gid="${r.groupId}" title="Trocar o torrent atual no qBittorrent (com confirmação)">${label}</button>`;
        } else {
            const isRemuxMovie = !isSeries && !!(r.eval && r.eval.isRemux);
            const resolution = (r.mi && r.mi.width >= 3000) || /\b(4k|2160p)\b/i.test(r.tagsText || '') ? '4K' : '1080p';
            const tags = buildQbitTags({ codec: r.mi ? r.mi.codec : '', source, resolution });
            const titleAttr = isRemuxMovie
                ? `Adicionar Remux no qBittorrent (incompleto: ${CONFIG.QBIT_REMUX_DOWNLOAD_PATH} → final: ${CONFIG.QBIT_REMUX_SAVE_PATH})${tags ? ` | Tags: ${tags}` : ''}`
                : `Adicionar direto no qBittorrent${tags ? ` | Tags: ${tags}` : ''}`;
            qbitBtnHtml = `<button class="bjs-qbit-add-btn" data-tid="${r.torrentId}" data-dl="${escapeHtml(r.downloadUrl)}" data-tags="${escapeHtml(tags)}"${isRemuxMovie ? ' data-remux="1"' : ''} title="${escapeHtml(titleAttr)}">➕ qBit</button>`;
        }
        return `
            <tr>
                <td>${firstColHtml}</td>
                <td>${escapeHtml(source)}</td>
                <td>${sizeCell}</td>
                <td>${buildCodecBitrateHtml(r.mi)}</td>
                <td>${r.seeders}</td>
                <td>${buildScoreTooltipHtml(r.eval.score, r.eval.breakdown)}</td>
                <td>${badgesHtml}</td>
                <td>
                    <div class="bjs-audit-actions-cell">
                        ${qbitBtnHtml}
                        <a class="bjs-dl-btn" href="${escapeHtml(r.downloadUrl)}" title="Baixar .torrent #${r.torrentId}">⬇ .torrent</a>
                    </div>
                </td>
            </tr>
        `;
    }

    function wireJumpLinks(container) {
        container.querySelectorAll('a.bjs-jump').forEach((a) => {
            a.addEventListener('click', () => {
                const target = document.getElementById(`torrent${a.dataset.tid}`);
                if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
        });
    }

    async function runAnalysis(rows, panel, isSeries = false, addedSet = new Set(), swappedSet = new Set()) {
        const btn = panel.querySelector('#bjs-run-btn');
        const out = panel.querySelector('#bjs-helper-out');
        btn.disabled = true;

        const pageHasSeeding = hasAnySeedingOnPage();
        let done = 0;
        const results = [];

        for (let i = 0; i < rows.length; i += CONFIG.CONCURRENCY) {
            const batch = rows.slice(i, i + CONFIG.CONCURRENCY);
            await Promise.all(batch.map(async (item) => {
                try {
                    item.mi = await fetchMediaInfo(item);
                } catch (err) {
                    item.mi = parseMediaInfo('');
                    item.fetchError = err.message;
                }
                item.eval = scoreRelease(item, pageHasSeeding, isSeries);
                results.push(item);
                done++;
                btn.textContent = `⏳ Lendo ${done}/${rows.length}...`;
            }));
            if (i + CONFIG.CONCURRENCY < rows.length) await sleep(CONFIG.DELAY_MS);
        }

        const best = pickBestRelease(results);
        if (!best) {
            out.innerHTML = `<div style="margin-top:8px;color:#9da7b3;">Nenhuma versão 1080p elegível encontrada.</div>`;
            btn.textContent = '🔄 Reanalisar';
            btn.disabled = false;
            return;
        }

        // Mantém o destaque verde apenas na linha vencedora (limpa destaques anteriores na tabela)
        document.querySelectorAll('tr.bjs-row-best').forEach((tr) => tr.classList.remove('bjs-row-best'));
        results.forEach((r) => r.tr.classList.toggle('bjs-row-best', r === best));

        let activeRow = swappedSet.size > 0
            ? null
            : (results.find((r) => r.isSeeding || r.isLeeching) || findActiveTorrentOnMoviePage(document));

        function renderAnalysisTable() {
            const pathBar = buildQbitPathBarHtml(isSeries, !activeRow);
            let html = `
                ${pathBar}
                <table class="bjs-table">
                    <thead>
                        <tr>
                            <th>#</th>
                            <th>Qualidade</th>
                            <th>Tamanho</th>
                            <th>Codec / Bitrate</th>
                            <th>Seeders</th>
                            <th>Score</th>
                            <th>Notas</th>
                            <th>Baixar</th>
                        </tr>
                    </thead>
                    <tbody>
            `;

            results.forEach((r, idx) => {
                const firstCol = `<a class="bjs-jump" data-tid="${r.torrentId}">${r === best ? '🏆' : idx + 1}</a>`;
                html += renderSingleRowHtml(r, firstCol, isSeries, addedSet, activeRow, swappedSet);
            });

            html += `</tbody></table>`;
            out.innerHTML = html;
            wireJumpLinks(out);
            wireQbitPathInput(out, isSeries);
            wireAddToQbitButtons(out, isSeries, addedSet);
            wireIndividualSwapButtons(
                out,
                (tid) => ({
                    targetRow: results.find((r) => r.torrentId === tid),
                    activeRow,
                    groupLabel: '',
                    isSeries,
                }),
                (targetRow, oldActive) => {
                    swappedSet.add(targetRow.torrentId);
                    if (oldActive) {
                        const matchInResults = results.find((r) => r.torrentId === oldActive.torrentId);
                        if (matchInResults) {
                            matchInResults.isSeeding = false;
                            matchInResults.isLeeching = false;
                        }
                    }
                    activeRow = null;
                    renderAnalysisTable();
                }
            );
        }

        renderAnalysisTable();

        btn.textContent = '🔄 Reanalisar';
        btn.disabled = false;
    }

    function initMoviePageMode() {
        const isSeries = isSeriesMoviePage(document);
        const rows = collect1080pRows(document);
        if (!rows.length) return;
        const panel = buildPanel(rows, isSeries);
        if (!panel) return;

        const addedSet = new Set();
        const swappedSet = new Set();
        panel.querySelector('#bjs-run-btn').addEventListener('click', () => runAnalysis(rows, panel, isSeries, addedSet, swappedSet));
        if (CONFIG.AUTO_ANALYZE) runAnalysis(rows, panel, isSeries, addedSet, swappedSet);
    }

    function initSeriesHubMode() {
        const groups = collectSeriesHubGroups(document);
        if (!groups.length) return;
        injectStyles();

        const mainCol = document.querySelector('div.main_column');
        if (!mainCol) return;

        const totalRows = groups.reduce((acc, g) => acc + g.rows.length, 0);
        const seedingGroupsCount = groups.filter((g) => !!(g.hubActiveTorrent?.isSeeding || g.rows.some((r) => r.isSeeding))).length;
        const seedingNote = seedingGroupsCount > 0
            ? ` • <span style="color:#7ee787;">🌱 ${seedingGroupsCount} temporada(s) semeando (bônus de seeders desativado só nelas)</span>`
            : '';

        const panel = document.createElement('div');
        panel.id = 'bjs-helper-panel';
        panel.innerHTML = `
            <div class="bjs-hdr">
                <div>
                    <strong>🎬 Analisador 1080p — Série (Wanbo X5 Pro + Som 2.1 + HD 4TB)</strong>
                    <span style="color:#9da7b3;margin-left:6px;">
                        ${groups.length} temporada(s)/grupo(s) • ${totalRows} versão(ões) Full HD${seedingNote}
                    </span>
                </div>
                <button class="bjs-btn" id="bjs-run-btn">🔍 Analisar todas as temporadas</button>
            </div>
            <div id="bjs-helper-out"></div>
        `;

        const table = mainCol.querySelector('table.torrent_table') || mainCol.querySelector('table');
        mainCol.insertBefore(panel, table || mainCol.firstChild);

        const btn = panel.querySelector('#bjs-run-btn');
        const out = panel.querySelector('#bjs-helper-out');
        let viewMode = 'all'; // 'all' | 'winners'
        let analyzedGroups = [];
        const addedSet = new Set();
        const swappedSet = new Set();

        function renderSeriesResults() {
            if (!analyzedGroups.length) {
                out.innerHTML = '';
                return;
            }
            const winners = analyzedGroups.filter((g) => g.best);
            const totalWinnerGiB = winners.reduce((acc, g) => acc + (g.best.sizeGiB || 0), 0);
            const totalWinnerEps = winners.reduce((acc, g) => acc + (g.best.mi.episodeCount || 0), 0);
            const epSuffix = totalWinnerEps > winners.length ? ` • ${totalWinnerEps} eps` : '';
            const needsPathBar = analyzedGroups.some((g) => !g.activeRow);

            let html = `
                <div class="bjs-series-toolbar">
                    <button class="bjs-pill ${viewMode === 'all' ? 'active' : ''}" data-mode="all">📋 Todas as versões</button>
                    <button class="bjs-pill ${viewMode === 'winners' ? 'active' : ''}" data-mode="winners">🏆 Só vencedoras (${winners.length})</button>
                    <span class="bjs-hd-summary">💾 Total das vencedoras: <span style="color:#7ee787;">${totalWinnerGiB.toFixed(1).replace('.', ',')} GiB</span>${epSuffix}</span>
                </div>
                ${buildQbitPathBarHtml(true, needsPathBar)}
            `;

            if (viewMode === 'winners') {
                html += `
                    <table class="bjs-table">
                        <thead>
                            <tr>
                                <th>Temporada</th>
                                <th>Qualidade</th>
                                <th>Tamanho</th>
                                <th>Codec / Bitrate</th>
                                <th>Seeders</th>
                                <th>Score</th>
                                <th>Notas</th>
                                <th>Baixar</th>
                            </tr>
                        </thead>
                        <tbody>
                `;
                winners.forEach((g) => {
                    const firstCol = `<a class="bjs-jump" data-tid="${g.best.torrentId}">🏆 ${escapeHtml(g.label)}</a>`;
                    html += renderSingleRowHtml(g.best, firstCol, true, addedSet, g.activeRow, swappedSet);
                });
                html += `</tbody></table>`;
            } else {
                analyzedGroups.forEach((g) => {
                    const bestSummary = g.best
                        ? `<span style="color:#7ee787;font-weight:600;font-size:11.5px;">🏆 ${escapeHtml(extractSourceLabel(g.best.tagsText))} • ${escapeHtml(g.best.sizeText)} • Score ${g.best.eval.score}</span>`
                        : `<span style="color:#9da7b3;font-size:11.5px;">Sem opção elegível</span>`;
                    html += `
                        <div class="bjs-season-block">
                            <div class="bjs-season-title">
                                <span>${escapeHtml(g.label)} <span style="color:#9da7b3;font-weight:400;">(${g.results.length} versão(ões))</span></span>
                                ${bestSummary}
                            </div>
                            <table class="bjs-table" style="margin-top:4px;">
                                <thead>
                                    <tr>
                                        <th>#</th>
                                        <th>Qualidade</th>
                                        <th>Tamanho</th>
                                        <th>Codec / Bitrate</th>
                                        <th>Seeders</th>
                                        <th>Score</th>
                                        <th>Notas</th>
                                        <th>Baixar</th>
                                    </tr>
                                </thead>
                                <tbody>
                    `;
                    g.results.forEach((r, idx) => {
                        const firstCol = `<a class="bjs-jump" data-tid="${r.torrentId}">${r === g.best ? '🏆' : idx + 1}</a>`;
                        html += renderSingleRowHtml(r, firstCol, true, addedSet, g.activeRow, swappedSet);
                    });
                    html += `</tbody></table></div>`;
                });
            }

            out.innerHTML = html;
            wireJumpLinks(out);
            wireQbitPathInput(out, true);
            wireAddToQbitButtons(out, true, addedSet);
            wireIndividualSwapButtons(
                out,
                (tid, gid) => {
                    const grp = analyzedGroups.find((g) => g.groupId === gid);
                    if (!grp) return null;
                    return {
                        targetRow: grp.results.find((r) => r.torrentId === tid),
                        activeRow: grp.activeRow,
                        groupLabel: grp.label,
                        isSeries: true,
                    };
                },
                (targetRow, oldActive, gid) => {
                    swappedSet.add(targetRow.torrentId);
                    const grp = analyzedGroups.find((g) => g.groupId === gid);
                    if (grp) {
                        if (oldActive) {
                            const matchInResults = grp.results.find((r) => r.torrentId === oldActive.torrentId);
                            if (matchInResults) {
                                matchInResults.isSeeding = false;
                                matchInResults.isLeeching = false;
                            }
                        }
                        grp.activeRow = null;
                    }
                    renderSeriesResults();
                }
            );
            out.querySelectorAll('.bjs-pill').forEach((p) => {
                p.addEventListener('click', () => {
                    viewMode = p.dataset.mode;
                    renderSeriesResults();
                });
            });
        }

        async function runAllSeasonsAnalysis() {
            btn.disabled = true;
            let done = 0;
            analyzedGroups = [];
            document.querySelectorAll('tr.bjs-row-best').forEach((tr) => tr.classList.remove('bjs-row-best'));

            for (const g of groups) {
                const groupHasSeeding = !!(g.hubActiveTorrent?.isSeeding || g.rows.some((r) => r.isSeeding));
                const results = [];
                for (let i = 0; i < g.rows.length; i += CONFIG.CONCURRENCY) {
                    const batch = g.rows.slice(i, i + CONFIG.CONCURRENCY);
                    await Promise.all(batch.map(async (item) => {
                        try {
                            item.mi = await fetchMediaInfo(item);
                        } catch (err) {
                            item.mi = parseMediaInfo('');
                            item.fetchError = err.message;
                        }
                        item.eval = scoreRelease(item, groupHasSeeding, true);
                        results.push(item);
                        done++;
                        btn.textContent = `⏳ Lendo ${done}/${totalRows}...`;
                    }));
                    if (i + CONFIG.CONCURRENCY < g.rows.length) await sleep(CONFIG.DELAY_MS);
                }

                const best = pickBestRelease(results);
                if (best) best.tr.classList.add('bjs-row-best');
                const alreadySwappedGroup = results.some((r) => swappedSet.has(r.torrentId));
                const activeRow = alreadySwappedGroup
                    ? null
                    : (results.find((r) => r.isSeeding || r.isLeeching) || g.hubActiveTorrent || null);
                analyzedGroups.push({ groupId: g.groupId, label: g.label, results, best, activeRow });
                renderSeriesResults();
            }

            btn.textContent = '🔄 Reanalisar todas';
            btn.disabled = false;
        }

        btn.addEventListener('click', runAllSeasonsAnalysis);
    }

    // ===================== MODO AUDITORIA EM LOTE =====================

    function parseSeedingListDoc(doc) {
        const items = [];
        const rows = doc.querySelectorAll('table.torrent_table tr.torrent_row, table.torrent_table tr.torrent');

        for (const tr of rows) {
            // Filtra apenas Filmes (ignora Séries, Jogos, etc.)
            const isMovie = !!tr.querySelector('td.cats_col .cats_filmes') && !tr.querySelector('a[href*="series.php"]');
            if (!isMovie) continue;

            const groupLink = tr.querySelector('td.big_info .group_info a[href*="torrents.php?id="]');
            if (!groupLink) continue;

            let groupId = null;
            let torrentId = null;
            try {
                const u = new URL(groupLink.getAttribute('href'), location.origin);
                groupId = u.searchParams.get('id');
                torrentId = u.searchParams.get('torrentid');
            } catch (_) {
                continue;
            }
            if (!groupId || !torrentId) continue;

            const title = groupLink.textContent.trim();
            const groupInfo = tr.querySelector('td.big_info .group_info');
            const infoText = groupInfo ? groupInfo.textContent.replace(/\s+/g, ' ').trim() : '';
            const yearMatch = infoText.match(/\[(\d{4})\]/);
            const year = yearMatch ? yearMatch[1] : '';

            const tds = tr.querySelectorAll('td');
            const sizeText = tds[3] ? tds[3].textContent.trim() : '—';
            const sizeGiB = parseSizeToGiB(sizeText);
            const seeders = tds[5] ? parseInt(tds[5].textContent.trim().replace(/[^\d]/g, ''), 10) || 0 : 0;

            items.push({
                groupId,
                torrentId,
                title,
                year,
                sizeText,
                sizeGiB,
                seeders,
                tagsSnippet: infoText,
            });
        }

        return items;
    }

    function getMaxPageFromDoc(doc) {
        let maxPage = 1;
        doc.querySelectorAll('div.linkbox a[href*="page="]').forEach((a) => {
            try {
                const p = parseInt(new URL(a.getAttribute('href'), location.origin).searchParams.get('page'), 10);
                if (!Number.isNaN(p) && p > maxPage) maxPage = p;
            } catch (_) { /* ignore */ }
        });
        return maxPage;
    }

    function groupMoviesByGroupId(entries) {
        const map = new Map();
        for (const e of entries) {
            if (!map.has(e.groupId)) {
                map.set(e.groupId, {
                    groupId: e.groupId,
                    title: e.title,
                    year: e.year,
                    seededTorrents: [],
                });
            }
            const g = map.get(e.groupId);
            if (!g.seededTorrents.some((t) => t.torrentId === e.torrentId)) {
                g.seededTorrents.push({
                    torrentId: e.torrentId,
                    sizeText: e.sizeText,
                    sizeGiB: e.sizeGiB,
                    seeders: e.seeders,
                    tagsSnippet: e.tagsSnippet,
                });
            }
        }
        return Array.from(map.values());
    }

    async function collectSeedingMovies(onlyCurrentPage, onProgress) {
        const currentUrl = new URL(location.href);
        const currentPageNum = parseInt(currentUrl.searchParams.get('page') || '1', 10) || 1;
        const maxPage = getMaxPageFromDoc(document);

        let allEntries = parseSeedingListDoc(document);
        if (onProgress) onProgress(`Lendo página ${currentPageNum}/${onlyCurrentPage ? currentPageNum : maxPage}...`);

        if (!onlyCurrentPage && maxPage > 1) {
            for (let p = 1; p <= maxPage; p++) {
                if (p === currentPageNum) continue;
                await sleep(CONFIG.AUDIT_PAGE_DELAY_MS);
                if (onProgress) onProgress(`Lendo listagem — página ${p}/${maxPage}...`);
                const pageUrl = new URL(location.href);
                pageUrl.searchParams.set('page', String(p));
                const html = await fetchTextWithRetry(pageUrl.pathname + pageUrl.search, { retries: 1, retryDelayMs: 2500 });
                const doc = new DOMParser().parseFromString(html, 'text/html');
                allEntries = allEntries.concat(parseSeedingListDoc(doc));
            }
        }

        return groupMoviesByGroupId(allEntries);
    }

    function loadAuditCache() {
        try {
            const raw = localStorage.getItem(CONFIG.AUDIT_CACHE_KEY);
            if (!raw) return {};
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch (_) {
            return {};
        }
    }

    function saveAuditCache(cache) {
        try {
            localStorage.setItem(CONFIG.AUDIT_CACHE_KEY, JSON.stringify(cache));
        } catch (_) { /* ignore quota */ }
    }

    function clearAuditCache() {
        try {
            localStorage.removeItem(CONFIG.AUDIT_CACHE_KEY);
        } catch (_) { /* ignore */ }
    }

    function getAuditCacheKey(movie) {
        const tids = movie.seededTorrents.map((t) => t.torrentId).sort().join(',');
        return `${movie.groupId}:${tids}`;
    }

    function compactRelease(r, includeDownloadUrl) {
        if (!r) return null;
        const resolution = (r.mi && r.mi.width >= 3000) || /\b(4k|2160p)\b/i.test(r.tagsText || '') ? '4K' : '1080p';
        const out = {
            torrentId: r.torrentId,
            source: extractSourceLabel(r.tagsText),
            resolution,
            sizeText: r.sizeText,
            sizeGiB: r.sizeGiB,
            codec: r.mi ? r.mi.codec : '?',
            isX265: r.mi ? !!r.mi.isX265 : false,
            isAV1: r.mi ? !!r.mi.isAV1 : false,
            videoBitrateMbps: r.mi ? r.mi.videoBitrateMbps : null,
            seeders: r.seeders,
            score: r.eval ? r.eval.score : null,
            breakdown: r.eval ? r.eval.breakdown : [],
            flags: r.eval ? r.eval.flags : [],
            fileName: r.mi ? (r.mi.fileName || '') : '',
        };
        if (includeDownloadUrl) out.downloadUrl = r.downloadUrl;
        return out;
    }

    async function auditMovie(movie, isSeedingList, cache, forceRefresh = false) {
        const cacheKey = getAuditCacheKey(movie);
        if (!forceRefresh && cache[cacheKey] && (Date.now() - cache[cacheKey].ts < CONFIG.AUDIT_CACHE_TTL_MS)) {
            return { entry: cache[cacheKey], fromCache: true };
        }

        const html = await fetchTextWithRetry(`/torrents.php?id=${movie.groupId}`, { retries: 1, retryDelayMs: 2500 });
        const doc = new DOMParser().parseFromString(html, 'text/html');

        const rows1080p = collect1080pRows(doc);
        const pageHasSeeding = isSeedingList || hasAnySeedingOnPage(doc);

        const results = [];
        for (let i = 0; i < rows1080p.length; i += CONFIG.CONCURRENCY) {
            const batch = rows1080p.slice(i, i + CONFIG.CONCURRENCY);
            await Promise.all(batch.map(async (item) => {
                try {
                    item.mi = await fetchMediaInfo(item);
                } catch (err) {
                    item.mi = parseMediaInfo('');
                    item.fetchError = err.message;
                }
                item.eval = scoreRelease(item, pageHasSeeding);
                results.push(item);
            }));
            if (i + CONFIG.CONCURRENCY < rows1080p.length) await sleep(CONFIG.DELAY_MS);
        }

        const best = pickBestRelease(results);
        const seededIdSet = new Set(movie.seededTorrents.map((t) => t.torrentId));
        const seededEligible = results
            .filter((r) => seededIdSet.has(r.torrentId))
            .sort((a, b) => b.eval.score - a.eval.score);

        let status = 'ok';
        let reason = '';
        let currentObj = null;
        const bestObj = compactRelease(best, true);

        if (seededEligible.length > 0) {
            const current = seededEligible[0];
            currentObj = compactRelease(current, false);
            if (results.length <= 1) {
                status = 'ok';
                reason = 'Única opção 1080p';
            } else if (!best || current.torrentId === best.torrentId || best.eval.score <= current.eval.score) {
                status = 'ok';
                reason = 'Já é o melhor';
            } else {
                const gain = best.eval.score - current.eval.score;
                if (gain >= CONFIG.AUDIT_MIN_UPGRADE_GAIN) {
                    status = 'upgrade';
                    reason = `Ganho de +${gain} pts`;
                } else {
                    status = 'minor_upgrade';
                    reason = `Upgrade leve (+${gain} pts)`;
                }
            }
        } else {
            const firstSeeded = movie.seededTorrents[0];
            const meta = findTorrentMetaInMovieDoc(doc, firstSeeded.torrentId);
            currentObj = {
                torrentId: firstSeeded.torrentId,
                source: extractSourceLabel(meta.tagsText || firstSeeded.tagsSnippet || ''),
                sizeText: meta.found ? meta.sizeText : firstSeeded.sizeText,
                sizeGiB: meta.found ? meta.sizeGiB : firstSeeded.sizeGiB,
                codec: '—',
                isX265: false,
                videoBitrateMbps: null,
                seeders: firstSeeded.seeders,
                score: null,
                breakdown: [],
                flags: [],
                fileName: '',
                extraLabel: meta.label,
            };
            if (best && best.seeders > 0) {
                status = 'out_of_spec';
                reason = `Fora do padrão (${meta.label})`;
            } else {
                status = 'no_1080p';
                reason = 'Sem 1080p elegível';
            }
        }

        const entry = {
            ts: Date.now(),
            listType: isSeedingList ? 'seeding' : 'snatched',
            groupId: movie.groupId,
            title: movie.title,
            year: movie.year,
            status,
            reason,
            eligibleCount: results.length,
            current: currentObj,
            best: bestObj,
        };

        // Remove chaves antigas do mesmo filme/aba para evitar duplicatas após trocas
        for (const [k, v] of Object.entries(cache)) {
            if (k !== cacheKey && v && v.groupId === movie.groupId && (!v.listType || v.listType === entry.listType)) {
                delete cache[k];
            }
        }
        cache[cacheKey] = entry;
        saveAuditCache(cache);
        return { entry, fromCache: false };
    }

    function exportAuditCsv(entries) {
        const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const header = [
            'Filme', 'Ano', 'GroupID', 'Status', 'Motivo',
            'Atual_ID', 'Atual_Origem', 'Atual_Extra', 'Atual_Tamanho_GiB', 'Atual_Codec', 'Atual_Bitrate_Mbps', 'Atual_Score', 'Atual_Arquivo',
            'Melhor_ID', 'Melhor_Origem', 'Melhor_Tamanho_GiB', 'Melhor_Codec', 'Melhor_Bitrate_Mbps', 'Melhor_Seeders', 'Melhor_Score',
            'Dif_HD_GiB', 'Link_Filme',
        ];
        const lines = [header.map(esc).join(';')];

        for (const e of entries) {
            const c = e.current || {};
            const b = e.best || {};
            const diff = (c.sizeGiB != null && b.sizeGiB != null)
                ? (b.sizeGiB - c.sizeGiB).toFixed(2).replace('.', ',')
                : '';
            lines.push([
                e.title,
                e.year,
                e.groupId,
                e.status,
                e.reason,
                c.torrentId || '',
                c.source || '',
                c.extraLabel || '',
                c.sizeGiB != null ? c.sizeGiB.toFixed(2).replace('.', ',') : '',
                c.codec || '',
                c.videoBitrateMbps != null ? c.videoBitrateMbps.toFixed(1).replace('.', ',') : '',
                c.score != null ? c.score : '',
                c.fileName || '',
                b.torrentId || '',
                b.source || '',
                b.sizeGiB != null ? b.sizeGiB.toFixed(2).replace('.', ',') : '',
                b.codec || '',
                b.videoBitrateMbps != null ? b.videoBitrateMbps.toFixed(1).replace('.', ',') : '',
                b.seeders != null ? b.seeders : '',
                b.score != null ? b.score : '',
                diff,
                `https://bj-share.info/torrents.php?id=${e.groupId}`,
            ].map(esc).join(';'));
        }

        const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `bj-share-auditoria-1080p-${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
            URL.revokeObjectURL(a.href);
            a.remove();
        }, 500);
    }

    // ===================== INTEGRAÇÃO qBittorrent WebUI =====================

    function qbitRequest({ method = 'GET', path, data = null, headers = {}, responseType = 'text', timeout = 15000 }) {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest !== 'function') {
                reject(new Error('GM_xmlhttpRequest indisponível. Atualize o script no Tampermonkey e permita acesso a localhost.'));
                return;
            }
            const base = getSavedQbitUrl();
            const finalHeaders = Object.assign(
                { Origin: base, Referer: `${base}/` },
                headers
            );
            GM_xmlhttpRequest({
                method,
                url: `${base}${path}`,
                data,
                headers: finalHeaders,
                responseType,
                timeout,
                onload: (res) => {
                    if (res.status === 401 || res.status === 403) {
                        reject(new Error(`Acesso negado pelo qBittorrent (HTTP ${res.status}). Em Opções → Interface Web, ative "Ignorar autenticação para clientes em localhost" (e, se estiver em outro PC da rede, adicione sua sub-rede na lista de permissões, ex.: 192.168.0.0/24) ou faça login em ${base}.`));
                        return;
                    }
                    resolve(res);
                },
                onerror: () => reject(new Error(`Não foi possível conectar ao qBittorrent em ${base}. Verifique se a Interface Web está ativa, se o IP/porta estão corretos e se você autorizou o @connect no Tampermonkey.`)),
                ontimeout: () => reject(new Error(`Tempo esgotado ao conectar ao qBittorrent em ${base}.`)),
            });
        });
    }

    async function qbitGetTorrents() {
        const res = await qbitRequest({ path: '/api/v2/torrents/info' });
        if (res.status !== 200) throw new Error(`Erro ao listar torrents no qBittorrent (HTTP ${res.status}).`);
        try {
            const parsed = JSON.parse(res.responseText);
            if (!Array.isArray(parsed)) throw new Error('formato inesperado');
            return parsed;
        } catch (_) {
            throw new Error(`Resposta inválida do qBittorrent em ${getSavedQbitUrl()} (não é JSON). Verifique se o IP e a porta apontam para a Interface Web do qBittorrent.`);
        }
    }

    async function qbitTestConnection() {
        const [verRes, torrents] = await Promise.all([
            qbitRequest({ path: '/api/v2/app/version' }),
            qbitGetTorrents(),
        ]);
        const version = (verRes.responseText || '').trim();
        return { version, count: torrents.length, torrents };
    }

    async function qbitGetTorrentFiles(hash) {
        const res = await qbitRequest({ path: `/api/v2/torrents/files?hash=${encodeURIComponent(hash)}` });
        if (res.status !== 200) return [];
        try {
            return JSON.parse(res.responseText);
        } catch (_) {
            return [];
        }
    }

    async function qbitAddTorrentBlob(arrayBuffer, fileName, savePath, category, downloadPath = '', tags = '', preserveAutoTMM = false) {
        const bytes = new Uint8Array(arrayBuffer);
        // Todo arquivo .torrent válido (bencoded dict) começa com 0x64 ('d')
        if (!bytes.length || bytes[0] !== 0x64) {
            throw new Error('O arquivo baixado do BJ-Share não é um .torrent válido (verifique se você continua logado).');
        }
        const form = new FormData();
        const safeName = (fileName || 'release.torrent').replace(/[\\/:*?"<>|]/g, '_');
        form.append('torrents', new Blob([bytes], { type: 'application/x-bittorrent' }), safeName);
        if (downloadPath) {
            form.append('autoTMM', 'false');
            form.append('useDownloadPath', 'true');
            form.append('downloadPath', downloadPath);
        } else if (savePath && !preserveAutoTMM) {
            form.append('autoTMM', 'false');
        }
        if (savePath) form.append('savepath', savePath);
        if (category) form.append('category', category);
        if (tags) form.append('tags', tags);

        const res = await qbitRequest({
            method: 'POST',
            path: '/api/v2/torrents/add',
            data: form,
        });
        const body = (res.responseText || '').trim();
        if (res.status === 409) {
            const existsErr = new Error('Este torrent já existe na lista do qBittorrent (pode estar pausado, parado ou já em andamento).');
            existsErr.code = 'ALREADY_EXISTS';
            throw existsErr;
        }
        if (res.status !== 200) {
            throw new Error(`qBittorrent recusou o .torrent (HTTP ${res.status}: ${body || 'sem resposta'}).`);
        }

        // Compatibilidade com qBittorrent <= v5.1 ("Ok.") e v5.2+ (JSON com success_count / added_torrent_ids)
        if (body === 'Ok.') {
            return { addedIds: [] };
        }
        let parsed = null;
        try {
            parsed = JSON.parse(body);
        } catch (_) {
            parsed = null;
        }
        if (parsed && typeof parsed === 'object') {
            const addedIds = Array.isArray(parsed.added_torrent_ids) ? parsed.added_torrent_ids.map((id) => String(id).toLowerCase()) : [];
            const okCount = Number(parsed.success_count || 0);
            const failCount = Number(parsed.failure_count || 0);
            if ((okCount > 0 || addedIds.length > 0) && failCount === 0) {
                return { addedIds };
            }
            if (okCount > 0) {
                return { addedIds };
            }
        }
        throw new Error(`qBittorrent recusou o .torrent (HTTP ${res.status}: ${body || 'sem resposta'}).`);
    }

    async function qbitDeleteTorrent(hash, deleteFiles) {
        const body = `hashes=${encodeURIComponent(hash)}&deleteFiles=${deleteFiles ? 'true' : 'false'}`;
        const res = await qbitRequest({
            method: 'POST',
            path: '/api/v2/torrents/delete',
            data: body,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
        if (res.status !== 200) {
            throw new Error(`Erro ao remover o torrent antigo no qBittorrent (HTTP ${res.status}).`);
        }
    }

    function stripMediaExt(name) {
        return String(name || '').replace(/\.(mkv|mp4|avi|iso|m2ts|ts|wmv|mov)$/i, '').trim();
    }

    function normalizeMatchText(str) {
        return stripMediaExt(str)
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[._\-\[\]()]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function extractTitleTokens(title) {
        return normalizeMatchText(title)
            .split(' ')
            .filter((t) => t.length >= 3 && !/^(the|and|for|por|com|dos|das|uma|uns|que|del)$/.test(t));
    }

    async function findOldTorrentInQbit(entry, qbitTorrents) {
        let fileName = (entry.current && entry.current.fileName) ? entry.current.fileName.trim() : '';

        // Para torrents fora do padrão (4K/3D/720p) cujo MediaInfo não foi lido na auditoria, busca sob demanda
        if (!fileName && entry.current && entry.current.torrentId) {
            try {
                const parsed = await fetchMediaInfo({ torrentId: entry.current.torrentId, groupId: entry.groupId });
                if (parsed && parsed.fileName) {
                    fileName = parsed.fileName.trim();
                    entry.current.fileName = fileName;
                }
            } catch (_) { /* prossegue para fallback */ }
        }

        const expectedBytes = entry.current?.sizeGiB ? entry.current.sizeGiB * 1073741824 : null;
        const bestFileNoExt = entry.best?.fileName ? stripMediaExt(entry.best.fileName).toLowerCase() : '';
        const guardNotBest = (cand) => {
            if (!bestFileNoExt) return true;
            return stripMediaExt(cand.name).toLowerCase() !== bestFileNoExt;
        };

        // Passo 1: nome exato (com ou sem extensão)
        if (fileName) {
            const targetFull = fileName.toLowerCase();
            const targetNoExt = stripMediaExt(fileName).toLowerCase();
            const exact = qbitTorrents.filter((t) => {
                const tn = String(t.name || '').trim().toLowerCase();
                return tn === targetFull || stripMediaExt(tn) === targetNoExt;
            }).filter(guardNotBest);

            if (exact.length === 1) return { match: exact[0] };
            if (exact.length > 1) {
                return { match: null, reason: `Encontrados ${exact.length} torrents com o mesmo nome "${fileName}" no qBittorrent (ambíguo).` };
            }

            // Passo 2: arquivo dentro de torrent multi-arquivo (filtra por tamanho ±5%, máx 10 candidatos)
            const sizeCandidates = expectedBytes
                ? qbitTorrents.filter((t) => {
                    const sz = t.total_size || t.size || 0;
                    return sz > 0 && Math.abs(sz - expectedBytes) / expectedBytes <= 0.05;
                }).filter(guardNotBest).slice(0, 10)
                : [];

            const insideMatches = [];
            for (const cand of sizeCandidates) {
                const files = await qbitGetTorrentFiles(cand.hash);
                const hit = files.some((f) => {
                    const base = String(f.name || '').split(/[\\/]/).pop().trim().toLowerCase();
                    return base === targetFull || stripMediaExt(base) === targetNoExt;
                });
                if (hit) insideMatches.push(cand);
            }
            if (insideMatches.length === 1) return { match: insideMatches[0] };
            if (insideMatches.length > 1) {
                return { match: null, reason: `Arquivo "${fileName}" encontrado em ${insideMatches.length} torrents diferentes no qBittorrent (ambíguo).` };
            }
        }

        // Passo 3: fallback por tamanho (±2%) + tokens do título/ano (ou temporada em séries) — somente se der EXATAMENTE 1 resultado
        if (expectedBytes) {
            const baseTitleOnly = String(entry.title || '').split('—')[0].trim();
            const rawTitleParts = baseTitleOnly.split(/[\[\]]/).map((s) => s.trim()).filter(Boolean);
            const titleVariants = rawTitleParts.length ? rawTitleParts : [baseTitleOnly];
            const yearStr = String(entry.year || '').trim();
            const isSeries = !!entry.isSeries;
            const seasonNum = entry.seasonNum || null;
            const seasonRegex = seasonNum
                ? new RegExp(`(?:\\bs0?${seasonNum}(?:e\\d+)?\\b|\\b(?:season|temporada)\\s*0?${seasonNum}\\b|\\b0?${seasonNum}[aª]?\\s*temporada\\b)`, 'i')
                : null;

            const fallbackMatches = qbitTorrents.filter((t) => {
                if (!guardNotBest(t)) return false;
                const sz = t.total_size || t.size || 0;
                if (!sz || Math.abs(sz - expectedBytes) / expectedBytes > 0.02) return false;
                const normName = normalizeMatchText(t.name);
                const titleHit = titleVariants.some((variant) => {
                    const toks = extractTitleTokens(variant);
                    return toks.length > 0 && toks.every((tok) => normName.includes(tok));
                });
                if (!titleHit) return false;
                if (isSeries) {
                    return !seasonRegex || seasonRegex.test(normName);
                }
                return !yearStr || normName.includes(yearStr);
            });

            if (fallbackMatches.length === 1) return { match: fallbackMatches[0] };
            if (fallbackMatches.length > 1) {
                return { match: null, reason: `Encontrados ${fallbackMatches.length} torrents parecidos por tamanho e título no qBittorrent (ambíguo).` };
            }
        }

        return {
            match: null,
            reason: fileName
                ? `Torrent antigo ("${fileName}") não foi encontrado no qBittorrent.`
                : `Não foi possível identificar o torrent antigo de "${entry.title}" no qBittorrent com segurança.`,
        };
    }

    function showSwapConfirmModal({ entry, oldTorrent, tags = '', batchIndex, batchTotal }) {
        return new Promise((resolve) => {
            const existing = document.getElementById('bjs-swap-modal-backdrop');
            if (existing) existing.remove();

            const b = entry.best;
            const oldSizeNum = (oldTorrent.total_size || oldTorrent.size || 0) / 1073741824;
            const oldSizeGiB = oldSizeNum.toFixed(2).replace('.', ',');
            const oldPct = ((oldTorrent.progress || 0) * 100).toFixed(1).replace('.', ',');
            const defaultSavePath = entry.isSeries ? CONFIG.QBIT_DEFAULT_SERIES_SAVE_PATH : CONFIG.QBIT_DEFAULT_SAVE_PATH;
            const savePath = oldTorrent.save_path || defaultSavePath;
            const category = oldTorrent.category || '(sem categoria)';
            const bestBr = b.videoBitrateMbps != null ? `${b.videoBitrateMbps.toFixed(1)} Mbps` : '?';
            const batchBadge = batchTotal > 1 ? `<span class="bjs-modal-batch">${batchIndex} de ${batchTotal}</span>` : '';
            const baseGiB = oldSizeNum > 0 ? oldSizeNum : entry.current?.sizeGiB;
            const diffFmt = (b.sizeGiB != null && baseGiB != null) ? formatGiBDiff(b.sizeGiB - baseGiB) : null;
            const diffLine = diffFmt ? ` • Dif. HD: <strong class="${diffFmt.cls}">${diffFmt.text}</strong>` : '';
            const tagsLine = tags ? `<br>Etiquetas: <strong>${escapeHtml(tags.split(',').join(', '))}</strong>` : '';

            const backdrop = document.createElement('div');
            backdrop.id = 'bjs-swap-modal-backdrop';
            backdrop.innerHTML = `
                <div id="bjs-swap-modal" role="dialog" aria-modal="true">
                    <h3>
                        <span>🔄 Confirmar troca no qBittorrent</span>
                        ${batchBadge}
                    </h3>
                    <div style="color:#b7c0cc;margin-bottom:4px;">
                        <strong>${escapeHtml(entry.title)}</strong>${entry.year ? ` [${escapeHtml(entry.year)}]` : ''}
                    </div>
                    <div class="bjs-modal-box rem">
                        <div><strong>❌ REMOVER do qBittorrent:</strong></div>
                        <div style="margin-top:3px;"><code>${escapeHtml(oldTorrent.name)}</code></div>
                        <div class="bjs-cell-sub" style="color:#d0d7de;">
                            Pasta: <strong>${escapeHtml(savePath)}</strong> • Categoria: <strong>${escapeHtml(category)}</strong>
                            <br>Tamanho: <strong>${oldSizeGiB} GiB</strong> • Progresso: <strong>${oldPct}%</strong> • Estado: <strong>${escapeHtml(oldTorrent.state || '?')}</strong>
                        </div>
                    </div>
                    <div class="bjs-modal-box add">
                        <div><strong>✅ ADICIONAR no qBittorrent:</strong></div>
                        <div style="margin-top:3px;">
                            #${escapeHtml(b.torrentId)} — <strong>${escapeHtml(b.source || '—')}</strong> • <strong>${escapeHtml(b.sizeText || '—')}</strong>
                            • ${escapeHtml(b.codec || '?')} ${escapeHtml(bestBr)}
                            • ${b.seeders ?? '?'} seed(s) • Score: <strong>${b.score ?? '?'}</strong>${diffLine}
                        </div>
                        <div class="bjs-cell-sub" style="color:#d0d7de;">
                            Será salvo em: <strong>${escapeHtml(savePath)}</strong>${oldTorrent.category ? ` (categoria: <strong>${escapeHtml(oldTorrent.category)}</strong>)` : ''}${tagsLine}
                        </div>
                    </div>
                    <label class="bjs-modal-del-warn">
                        <input type="checkbox" id="bjs-modal-del-files" checked>
                        <span>🗑️ <strong>Também apagar permanentemente os arquivos antigos do HD</strong><br>(Atenção: não vai para a Lixeira! Desmarque se quiser remover só da lista do qBittorrent.)</span>
                    </label>
                    <div class="bjs-modal-actions">
                        <button class="bjs-mbtn cancel" id="bjs-modal-cancel">❌ Cancelar</button>
                        ${batchTotal > 1 ? `<button class="bjs-mbtn skip" id="bjs-modal-skip">⏭ Pular este</button>` : ''}
                        <button class="bjs-mbtn confirm" id="bjs-modal-confirm">✅ Confirmar troca</button>
                    </div>
                </div>
            `;

            const cleanup = (result) => {
                document.removeEventListener('keydown', onKey);
                backdrop.remove();
                resolve(result);
            };
            const onKey = (ev) => {
                if (ev.key === 'Escape') cleanup({ action: 'cancel', deleteFiles: false });
            };
            document.addEventListener('keydown', onKey);

            backdrop.querySelector('#bjs-modal-cancel').addEventListener('click', () => cleanup({ action: 'cancel', deleteFiles: false }));
            const skipBtn = backdrop.querySelector('#bjs-modal-skip');
            if (skipBtn) skipBtn.addEventListener('click', () => cleanup({ action: 'skip', deleteFiles: false }));
            backdrop.querySelector('#bjs-modal-confirm').addEventListener('click', () => {
                const del = backdrop.querySelector('#bjs-modal-del-files').checked;
                cleanup({ action: 'confirm', deleteFiles: del });
            });

            document.body.appendChild(backdrop);
        });
    }

    async function swapEntryInQbit(entry, qbitTorrents, batchInfo = { index: 1, total: 1 }) {
        if (!entry.best || !entry.best.downloadUrl) {
            alert(`"${entry.title}" não possui link de download para o melhor 1080p.`);
            return 'error';
        }

        const found = await findOldTorrentInQbit(entry, qbitTorrents);
        if (!found.match) {
            alert(`⚠️ Troca cancelada com segurança para "${entry.title}":\n\n${found.reason}`);
            return 'error';
        }

        const oldTorrent = found.match;
        const tags = buildQbitTags({
            codec: entry.best.codec,
            source: entry.best.source,
            resolution: entry.best.resolution || '1080p',
        });
        const choice = await showSwapConfirmModal({
            entry,
            oldTorrent,
            tags,
            batchIndex: batchInfo.index,
            batchTotal: batchInfo.total,
        });
        if (choice.action !== 'confirm') return choice.action;

        // 1. Baixa o .torrent novo em memória usando a sessão autenticada do BJ-Share
        const fullDlUrl = new URL(entry.best.downloadUrl, location.origin).href;
        const dlRes = await fetch(fullDlUrl, { credentials: 'same-origin' });
        if (!dlRes.ok) {
            throw new Error(`Falha ao baixar o novo .torrent do BJ-Share (HTTP ${dlRes.status}).`);
        }
        const buf = await dlRes.arrayBuffer();

        // 2. Adiciona o NOVO torrent primeiro (só remove o antigo se a adição for confirmada)
        const defaultSavePath = entry.isSeries ? CONFIG.QBIT_DEFAULT_SERIES_SAVE_PATH : CONFIG.QBIT_DEFAULT_SAVE_PATH;
        const savePath = oldTorrent.save_path || defaultSavePath;
        const category = oldTorrent.category || '';
        const preserveAutoTMM = !!(category && oldTorrent.auto_tmm === true);
        const newFileName = `bjshare-${entry.best.torrentId}.torrent`;
        let addResult;
        try {
            addResult = await qbitAddTorrentBlob(buf, newFileName, savePath, category, '', tags, preserveAutoTMM);
        } catch (err) {
            throw new Error(`${err.message} O torrent antigo NÃO foi removido.`);
        }

        // Proteção extra: nunca remove o torrent se o hash retornado for o mesmo do antigo
        const oldHashLower = String(oldTorrent.hash || '').toLowerCase();
        if (addResult && Array.isArray(addResult.addedIds) && oldHashLower && addResult.addedIds.includes(oldHashLower)) {
            throw new Error('O novo .torrent possui o mesmo hash do torrent antigo já existente no qBittorrent. Remoção cancelada por segurança.');
        }

        // 3. Remove o torrent antigo do qBittorrent (e do HD se o usuário deixou marcado)
        await qbitDeleteTorrent(oldTorrent.hash, choice.deleteFiles);
        const removedIdx = qbitTorrents.findIndex((t) => t.hash === oldTorrent.hash);
        if (removedIdx !== -1) qbitTorrents.splice(removedIdx, 1);

        // 4. Atualiza estado local e cache (somente quando veio do Auditor)
        entry.swapped = true;
        entry.swappedAt = Date.now();
        entry.swappedDeletedFiles = choice.deleteFiles;
        if (entry.listType) {
            const cache = loadAuditCache();
            for (const [k, v] of Object.entries(cache)) {
                if (v && v.groupId === entry.groupId && (!v.listType || v.listType === entry.listType)) {
                    cache[k] = entry;
                }
            }
            saveAuditCache(cache);
        }
        return 'swapped';
    }

    function initAuditMode(listType) {
        const table = document.querySelector('#content > div.thin table.torrent_table') || document.querySelector('table.torrent_table');
        if (!table) return;

        injectStyles();

        const isSeedingList = listType === 'seeding';
        const listLabel = isSeedingList ? 'Torrents Semeando' : 'Torrents Concluídos';
        const maxPage = getMaxPageFromDoc(document);
        const pageMovies = parseSeedingListDoc(document).length;

        const panel = document.createElement('div');
        panel.id = 'bjs-audit-panel';
        panel.innerHTML = `
            <div class="bjs-hdr">
                <div>
                    <strong>🎬 Auditor 1080p em Lote — ${escapeHtml(listLabel)}</strong>
                    <span style="color:#9da7b3;margin-left:6px;">
                        ${pageMovies} filme(s) nesta página • ${maxPage} página(s)
                    </span>
                </div>
                <div class="bjs-actions">
                    <button class="bjs-btn" id="bjs-audit-all-btn">🔍 Auditar todos os filmes</button>
                    <button class="bjs-btn secondary" id="bjs-audit-page-btn">📄 Auditar só esta página</button>
                    <button class="bjs-btn secondary" id="bjs-qbit-test-btn">🔌 Testar qBit</button>
                    <button class="bjs-btn" id="bjs-swap-selected-btn" disabled>🔄 Trocar selecionados (0)</button>
                    <button class="bjs-btn warn" id="bjs-audit-pause-btn" style="display:none;">⏸ Pausar</button>
                    <button class="bjs-btn danger" id="bjs-audit-stop-btn" style="display:none;">⏹ Parar</button>
                    <button class="bjs-btn secondary" id="bjs-audit-csv-btn" disabled>📥 Exportar CSV</button>
                    <button class="bjs-btn danger" id="bjs-audit-clear-btn">🗑 Limpar cache</button>
                </div>
            </div>
            <div class="bjs-qbit-path-bar">
                ${buildQbitUrlFieldHtml()}
            </div>
            <div class="bjs-progress-wrap" id="bjs-audit-progress">
                <div class="bjs-progress-bar-bg"><div class="bjs-progress-bar-fill" id="bjs-audit-bar"></div></div>
                <div class="bjs-progress-text">
                    <span id="bjs-audit-status-text">Pronto.</span>
                    <span id="bjs-audit-count-text"></span>
                </div>
            </div>
            <div id="bjs-audit-out"></div>
        `;
        table.before(panel);
        wireQbitUrlInput(panel);

        const titleWrap = panel.querySelector('.bjs-hdr > div:first-child');
        const btnAll = panel.querySelector('#bjs-audit-all-btn');
        const btnPage = panel.querySelector('#bjs-audit-page-btn');
        const btnQbitTest = panel.querySelector('#bjs-qbit-test-btn');
        const btnSwapSelected = panel.querySelector('#bjs-swap-selected-btn');
        const btnPause = panel.querySelector('#bjs-audit-pause-btn');
        const btnStop = panel.querySelector('#bjs-audit-stop-btn');
        const btnCsv = panel.querySelector('#bjs-audit-csv-btn');
        const btnClear = panel.querySelector('#bjs-audit-clear-btn');
        const progWrap = panel.querySelector('#bjs-audit-progress');
        const progBar = panel.querySelector('#bjs-audit-bar');
        const statusText = panel.querySelector('#bjs-audit-status-text');
        const countText = panel.querySelector('#bjs-audit-count-text');
        const out = panel.querySelector('#bjs-audit-out');

        let isRunning = false;
        let isSwapping = false;
        let isPaused = false;
        let stopRequested = false;
        let activeFilter = 'attention'; // 'attention' | 'upgrade' | 'out_of_spec' | 'minor_upgrade' | 'ok' | 'all'
        let currentEntries = [];
        const selectedGroupIds = new Set();

        function isSwappable(e) {
            return !!(e && e.best && e.best.downloadUrl && e.status !== 'ok' && !e.swapped);
        }

        function updateSelectedBtn() {
            const validCount = currentEntries.filter((e) => selectedGroupIds.has(e.groupId) && isSwappable(e)).length;
            btnSwapSelected.textContent = `🔄 Trocar selecionados (${validCount})`;
            btnSwapSelected.disabled = validCount === 0 || isRunning || isSwapping;
        }

        function setQbitBadge(text, ok) {
            let badge = titleWrap.querySelector('.bjs-qbit-status');
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'bjs-qbit-status';
                titleWrap.appendChild(badge);
            }
            badge.textContent = text;
            badge.className = `bjs-qbit-status ${ok ? 'ok' : 'err'}`;
        }

        function setRunningUi(running) {
            btnAll.disabled = running || isSwapping;
            btnPage.disabled = running || isSwapping;
            btnClear.disabled = running || isSwapping;
            btnPause.style.display = running ? 'inline-block' : 'none';
            btnStop.style.display = running ? 'inline-block' : 'none';
            if (!running) {
                btnPause.textContent = '⏸ Pausar';
                isPaused = false;
                stopRequested = false;
            }
            updateSelectedBtn();
        }

        function statusBadge(entry) {
            if (entry.swapped) return `<span class="bjs-badge good">✅ Trocado</span>`;
            if (entry.status === 'upgrade') return `<span class="bjs-badge warn">🔄 Vale trocar</span>`;
            if (entry.status === 'minor_upgrade') return `<span class="bjs-badge muted">💡 Upgrade leve</span>`;
            if (entry.status === 'out_of_spec') return `<span class="bjs-badge warn">⚠️ Fora do padrão</span>`;
            if (entry.status === 'ok') return `<span class="bjs-badge good">✅ Melhor</span>`;
            if (entry.status === 'error') return `<span class="bjs-badge bad">❌ Erro</span>`;
            return `<span class="bjs-badge muted">❌ Sem 1080p</span>`;
        }

        function renderResults() {
            btnCsv.disabled = currentEntries.length === 0;
            updateSelectedBtn();
            if (!currentEntries.length) {
                out.innerHTML = '';
                return;
            }

            const counts = {
                upgrade: currentEntries.filter((e) => !e.swapped && e.status === 'upgrade').length,
                minor_upgrade: currentEntries.filter((e) => !e.swapped && e.status === 'minor_upgrade').length,
                out_of_spec: currentEntries.filter((e) => !e.swapped && e.status === 'out_of_spec').length,
                ok: currentEntries.filter((e) => !e.swapped && e.status === 'ok').length,
                swapped: currentEntries.filter((e) => !!e.swapped).length,
                all: currentEntries.length,
            };
            counts.attention = counts.upgrade + counts.out_of_spec;

            // Impacto total no HD apenas para os filmes pendentes em atenção (Vale trocar + Fora do padrão)
            let totalDiff = 0;
            let diffCount = 0;
            for (const e of currentEntries) {
                if (!e.swapped && (e.status === 'upgrade' || e.status === 'out_of_spec') && e.current?.sizeGiB != null && e.best?.sizeGiB != null) {
                    totalDiff += (e.best.sizeGiB - e.current.sizeGiB);
                    diffCount++;
                }
            }
            const hdFmt = formatGiBDiff(diffCount ? totalDiff : null);
            const hdLabel = diffCount
                ? `<span class="bjs-hd-summary">💾 Diferença HD (${diffCount}): <span class="${hdFmt.cls}">${hdFmt.text}</span></span>`
                : '';

            const filtered = currentEntries.filter((e) => {
                if (activeFilter === 'swapped') return !!e.swapped;
                if (activeFilter === 'attention') return !e.swapped && (e.status === 'upgrade' || e.status === 'out_of_spec');
                if (activeFilter === 'all') return true;
                return !e.swapped && e.status === activeFilter;
            });

            // Ordena: upgrade primeiro (maior ganho de score), depois out_of_spec, depois minor_upgrade, depois resto
            const rankOrder = { upgrade: 0, out_of_spec: 1, minor_upgrade: 2, error: 3, no_1080p: 4, ok: 5 };
            filtered.sort((a, b) => {
                const ra = rankOrder[a.status] ?? 6;
                const rb = rankOrder[b.status] ?? 6;
                if (ra !== rb) return ra - rb;
                if (a.status === 'upgrade' || a.status === 'minor_upgrade') {
                    const ga = (a.best?.score ?? 0) - (a.current?.score ?? 0);
                    const gb = (b.best?.score ?? 0) - (b.current?.score ?? 0);
                    return gb - ga;
                }
                return (a.title || '').localeCompare(b.title || '', 'pt-BR');
            });

            const pill = (id, label) => `<button class="bjs-pill ${activeFilter === id ? 'active' : ''}" data-filter="${id}">${label}</button>`;

            let html = `
                <div class="bjs-filters">
                    ${pill('attention', `⚡ Atenção (${counts.attention})`)}
                    ${pill('upgrade', `🔄 Vale trocar (${counts.upgrade})`)}
                    ${pill('out_of_spec', `⚠️ Fora do padrão (${counts.out_of_spec})`)}
                    ${pill('minor_upgrade', `💡 Upgrade leve (${counts.minor_upgrade})`)}
                    ${pill('ok', `✅ Já é o melhor (${counts.ok})`)}
                    ${counts.swapped > 0 ? pill('swapped', `✅ Trocados (${counts.swapped})`) : ''}
                    ${pill('all', `Todos (${counts.all})`)}
                    ${hdLabel}
                </div>
            `;

            if (!filtered.length) {
                html += `<div style="margin-top:10px;color:#9da7b3;">Nenhum filme neste filtro.</div>`;
                out.innerHTML = html;
            } else {
                const swappableVisible = filtered.filter(isSwappable);
                const allVisibleChecked = swappableVisible.length > 0 && swappableVisible.every((e) => selectedGroupIds.has(e.groupId));
                html += `
                    <table class="bjs-table">
                        <thead>
                            <tr>
                                <th class="bjs-chk-cell"><input type="checkbox" id="bjs-select-all" ${allVisibleChecked ? 'checked' : ''} ${swappableVisible.length ? '' : 'disabled'} title="Selecionar todos desta aba"></th>
                                <th>Filme</th>
                                <th>Status</th>
                                <th>Seu atual</th>
                                <th>Melhor 1080p</th>
                                <th>Dif. HD</th>
                                <th>Ação</th>
                            </tr>
                        </thead>
                        <tbody>
                `;

                for (const e of filtered) {
                    const c = e.current || {};
                    const b = e.best || null;
                    const diffVal = (c.sizeGiB != null && b?.sizeGiB != null) ? (b.sizeGiB - c.sizeGiB) : null;
                    const diffInfo = diffVal !== null ? formatGiBDiff(diffVal) : { text: '—', cls: '' };
                    const swapVariant = diffVal === null ? 'neutral' : (diffVal < -0.05 ? 'save' : (diffVal > 0.05 ? 'cost' : 'neutral'));

                    const copyBtn = c.fileName
                        ? `<button class="bjs-copy-btn" data-copy="${escapeHtml(c.fileName)}" title="Copiar nome do arquivo: ${escapeHtml(c.fileName)}">📋</button>`
                        : '';

                    let currentHtml = '—';
                    if (e.status === 'error') {
                        currentHtml = `<span style="color:#ffa198;">${escapeHtml(e.reason || 'Falha')}</span>`;
                    } else if (c.extraLabel) {
                        currentHtml = `<strong>${escapeHtml(c.extraLabel)}</strong> • ${escapeHtml(c.sizeText || '—')}${copyBtn}`;
                        if (c.source && c.source !== '—') {
                            currentHtml += `<div class="bjs-cell-sub">${escapeHtml(c.source)}</div>`;
                        }
                    } else {
                        const cScoreHtml = c.score != null ? ` • Score: ${buildScoreTooltipHtml(c.score, c.breakdown)}` : '';
                        currentHtml = `${escapeHtml(c.source || '—')} • ${escapeHtml(c.sizeText || '—')}${copyBtn}
                            <div class="bjs-cell-sub">${buildCodecBitrateHtml(c)}${cScoreHtml}</div>`;
                    }

                    let bestHtml = '—';
                    if (b) {
                        const badgesHtml = (b.flags || []).length
                            ? `<div class="bjs-table-badges" style="margin-top:3px;">${b.flags.map((f) => `<span class="bjs-badge ${f.tone || ''}">${escapeHtml(f.label)}</span>`).join('')}</div>`
                            : '';
                        bestHtml = `${escapeHtml(b.source || '—')} • ${escapeHtml(b.sizeText || '—')} • ${b.seeders ?? '?'} seed(s)
                            <div class="bjs-cell-sub">${buildCodecBitrateHtml(b)} • Score: ${buildScoreTooltipHtml(b.score, b.breakdown)}</div>
                            ${badgesHtml}`;
                    }

                    const canSwap = isSwappable(e);
                    const chkHtml = canSwap
                        ? `<input type="checkbox" class="bjs-row-chk" data-gid="${e.groupId}" ${selectedGroupIds.has(e.groupId) ? 'checked' : ''}>`
                        : '';
                    const actionsHtml = e.swapped
                        ? `<span class="bjs-badge good">✅ Trocado</span>`
                        : (canSwap
                            ? `<button class="bjs-swap-btn ${swapVariant}" data-gid="${e.groupId}" title="Trocar no qBittorrent (com confirmação)">🔄 Trocar</button>
                               <a class="bjs-dl-btn" href="${escapeHtml(b.downloadUrl)}" title="Baixar melhor .torrent (#${b.torrentId})">⬇ .torrent</a>`
                            : '');

                    html += `
                        <tr>
                            <td class="bjs-chk-cell">${chkHtml}</td>
                            <td>
                                <a class="bjs-movie-link" href="/torrents.php?id=${e.groupId}" target="_blank" rel="noopener">${escapeHtml(e.title)}</a>
                                ${e.year ? `<div class="bjs-cell-sub">[${escapeHtml(e.year)}] • ${e.eligibleCount || 0} versão(ões) 1080p</div>` : `<div class="bjs-cell-sub">${e.eligibleCount || 0} versão(ões) 1080p</div>`}
                            </td>
                            <td>
                                ${statusBadge(e)}
                                <div class="bjs-cell-sub">${escapeHtml(e.reason || '')}</div>
                            </td>
                            <td>${currentHtml}</td>
                            <td>${bestHtml}</td>
                            <td><span class="${diffInfo.cls}" style="font-weight:700;white-space:nowrap;">${diffInfo.text}</span></td>
                            <td>
                                <div class="bjs-audit-actions-cell">
                                    ${actionsHtml}
                                    <a class="bjs-icon-link" href="/torrents.php?id=${e.groupId}" target="_blank" rel="noopener" title="Abrir página do filme">🔗</a>
                                </div>
                            </td>
                        </tr>
                    `;
                }

                html += `</tbody></table>`;
                out.innerHTML = html;
            }

            out.querySelectorAll('.bjs-pill').forEach((p) => {
                p.addEventListener('click', () => {
                    activeFilter = p.dataset.filter;
                    renderResults();
                });
            });

            const selAll = out.querySelector('#bjs-select-all');
            if (selAll) {
                selAll.addEventListener('change', () => {
                    filtered.filter(isSwappable).forEach((e) => {
                        if (selAll.checked) selectedGroupIds.add(e.groupId);
                        else selectedGroupIds.delete(e.groupId);
                    });
                    renderResults();
                });
            }

            out.querySelectorAll('.bjs-row-chk').forEach((chk) => {
                chk.addEventListener('change', () => {
                    if (chk.checked) selectedGroupIds.add(chk.dataset.gid);
                    else selectedGroupIds.delete(chk.dataset.gid);
                    updateSelectedBtn();
                });
            });

            out.querySelectorAll('.bjs-swap-btn').forEach((btn) => {
                btn.addEventListener('click', async () => {
                    if (isSwapping || isRunning) return;
                    const entry = currentEntries.find((e) => e.groupId === btn.dataset.gid);
                    if (!entry) return;
                    isSwapping = true;
                    btn.disabled = true;
                    updateSelectedBtn();
                    try {
                        const qbitTorrents = await qbitGetTorrents();
                        const res = await swapEntryInQbit(entry, qbitTorrents, { index: 1, total: 1 });
                        if (res === 'swapped') {
                            selectedGroupIds.delete(entry.groupId);
                            progWrap.style.display = 'block';
                            statusText.textContent = `✅ "${entry.title}" trocado no qBittorrent com sucesso!`;
                            setQbitBadge(`🟢 qBit (${qbitTorrents.length})`, true);
                        }
                    } catch (err) {
                        alert(`❌ Erro na troca de "${entry.title}":\n\n${err.message}`);
                        setQbitBadge('🔴 Erro qBit', false);
                    } finally {
                        isSwapping = false;
                        renderResults();
                    }
                });
            });

            out.querySelectorAll('.bjs-copy-btn').forEach((b) => {
                b.addEventListener('click', async () => {
                    try {
                        await navigator.clipboard.writeText(b.dataset.copy);
                        const old = b.textContent;
                        b.textContent = '✅';
                        setTimeout(() => { b.textContent = old; }, 1200);
                    } catch (_) {
                        prompt('Nome do arquivo:', b.dataset.copy);
                    }
                });
            });
        }

        async function runAudit(onlyCurrentPage) {
            if (isRunning) return;
            isRunning = true;
            isPaused = false;
            stopRequested = false;
            setRunningUi(true);
            progWrap.style.display = 'block';
            progBar.style.width = '0%';
            statusText.textContent = 'Coletando lista de filmes...';
            countText.textContent = '';

            let movies = [];
            try {
                movies = await collectSeedingMovies(onlyCurrentPage, (msg) => {
                    statusText.textContent = msg;
                });
            } catch (err) {
                statusText.textContent = `Erro ao coletar páginas: ${err.message}`;
                isRunning = false;
                setRunningUi(false);
                return;
            }

            const cache = loadAuditCache();
            currentEntries = [];
            let done = 0;

            for (const movie of movies) {
                while (isPaused && isRunning && !stopRequested) {
                    statusText.textContent = `⏸ Pausado em ${done}/${movies.length}...`;
                    await sleep(300);
                }
                if (stopRequested) break;

                statusText.textContent = `Analisando: ${movie.title}${movie.year ? ` [${movie.year}]` : ''}...`;
                countText.textContent = `${done}/${movies.length}`;

                let fromCache = false;
                try {
                    const res = await auditMovie(movie, isSeedingList, cache, false);
                    currentEntries.push(res.entry);
                    fromCache = res.fromCache;
                } catch (err) {
                    currentEntries.push({
                        ts: Date.now(),
                        listType: isSeedingList ? 'seeding' : 'snatched',
                        groupId: movie.groupId,
                        title: movie.title,
                        year: movie.year,
                        status: 'error',
                        reason: err.message,
                        eligibleCount: 0,
                        current: null,
                        best: null,
                    });
                }

                done++;
                const pct = movies.length ? Math.round((done / movies.length) * 100) : 100;
                progBar.style.width = `${pct}%`;
                countText.textContent = `${done}/${movies.length} (${pct}%)`;
                renderResults();

                if (!fromCache && done < movies.length && !stopRequested) {
                    await sleep(CONFIG.AUDIT_MOVIE_DELAY_MS);
                }
            }

            statusText.textContent = stopRequested
                ? `⏹ Auditoria interrompida em ${done}/${movies.length} filme(s) (progresso salvo no cache).`
                : `✅ Auditoria concluída (${movies.length} filme(s) analisados).`;
            isRunning = false;
            setRunningUi(false);
        }

        async function runBatchSwap() {
            if (isSwapping || isRunning) return;
            const queue = currentEntries.filter((e) => selectedGroupIds.has(e.groupId) && isSwappable(e));
            if (!queue.length) return;

            isSwapping = true;
            setRunningUi(false);
            progWrap.style.display = 'block';
            progBar.style.width = '0%';
            statusText.textContent = 'Conectando ao qBittorrent...';

            let qbitTorrents = [];
            try {
                qbitTorrents = await qbitGetTorrents();
                setQbitBadge(`🟢 qBit (${qbitTorrents.length})`, true);
            } catch (err) {
                setQbitBadge('🔴 Erro qBit', false);
                statusText.textContent = `❌ ${err.message}`;
                alert(err.message);
                isSwapping = false;
                renderResults();
                return;
            }

            let swappedCount = 0;
            let skippedCount = 0;
            let errorCount = 0;

            for (let i = 0; i < queue.length; i++) {
                const entry = queue[i];
                statusText.textContent = `Trocando ${i + 1}/${queue.length}: ${entry.title}...`;
                countText.textContent = `${i + 1}/${queue.length}`;
                try {
                    const res = await swapEntryInQbit(entry, qbitTorrents, { index: i + 1, total: queue.length });
                    if (res === 'swapped') {
                        swappedCount++;
                        selectedGroupIds.delete(entry.groupId);
                    } else if (res === 'skip') {
                        skippedCount++;
                    } else if (res === 'cancel') {
                        skippedCount += (queue.length - i);
                        break;
                    } else {
                        errorCount++;
                    }
                } catch (err) {
                    errorCount++;
                    alert(`❌ Erro na troca de "${entry.title}":\n\n${err.message}`);
                }
                const pct = Math.round(((i + 1) / queue.length) * 100);
                progBar.style.width = `${pct}%`;
                renderResults();
            }

            statusText.textContent = `✅ Troca concluída: ${swappedCount} trocado(s), ${skippedCount} pulado(s), ${errorCount} erro(s).`;
            isSwapping = false;
            renderResults();
        }

        btnAll.addEventListener('click', () => runAudit(false));
        btnPage.addEventListener('click', () => runAudit(true));
        btnQbitTest.addEventListener('click', async () => {
            btnQbitTest.disabled = true;
            try {
                const info = await qbitTestConnection();
                setQbitBadge(`🟢 qBit ${info.version} (${info.count})`, true);
            } catch (err) {
                setQbitBadge('🔴 qBit offline/bloqueado', false);
                alert(err.message);
            } finally {
                btnQbitTest.disabled = false;
            }
        });
        btnSwapSelected.addEventListener('click', () => runBatchSwap());
        btnPause.addEventListener('click', () => {
            isPaused = !isPaused;
            btnPause.textContent = isPaused ? '▶ Retomar' : '⏸ Pausar';
        });
        btnStop.addEventListener('click', () => {
            stopRequested = true;
            isPaused = false;
        });
        btnCsv.addEventListener('click', () => exportAuditCsv(currentEntries));
        btnClear.addEventListener('click', () => {
            clearAuditCache();
            currentEntries = [];
            selectedGroupIds.clear();
            progWrap.style.display = 'none';
            statusText.textContent = 'Cache limpo.';
            renderResults();
        });

        // Carrega automaticamente resultados já salvos no localStorage ao abrir/recarregar a aba (deduplicando por filme)
        const initialCache = loadAuditCache();
        const dedupByGroup = new Map();
        for (const e of Object.values(initialCache)) {
            if (!e || !e.groupId) continue;
            if (e.listType && e.listType !== listType) continue;
            if (Date.now() - (e.ts || 0) >= CONFIG.AUDIT_CACHE_TTL_MS) continue;
            const prev = dedupByGroup.get(e.groupId);
            if (!prev || (e.ts || 0) >= (prev.ts || 0)) {
                dedupByGroup.set(e.groupId, e);
            }
        }
        const cachedList = Array.from(dedupByGroup.values());
        if (cachedList.length) {
            currentEntries = cachedList;
            progWrap.style.display = 'block';
            progBar.style.width = '100%';
            statusText.textContent = `📦 Exibindo ${cachedList.length} filme(s) do cache salvo. Clique em "Auditar" para atualizar/continuar.`;
            countText.textContent = '';
            renderResults();
        }
    }

    function init() {
        const params = new URLSearchParams(location.search);
        if (location.pathname.endsWith('/series.php') && params.has('id')) {
            initSeriesHubMode();
            return;
        }
        const type = params.get('type');
        if (type === 'seeding' || type === 'snatched') {
            initAuditMode(type);
            return;
        }
        if (params.has('id') || params.has('torrentid')) {
            initMoviePageMode();
        }
    }

    init();
})();
