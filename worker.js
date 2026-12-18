'use strict';

const {
    execFileSync,
    spawn
} = require('child_process');

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const {
    pipeline
} = require('stream/promises');

const {
    Transform
} = require('stream');

const FormData = require('form-data');

const {
    S3Client,
    PutObjectCommand
} = require('@aws-sdk/client-s3');

const {
    randomUUID,
    createHash
} = require('crypto');

// ========================================
// CLOUDFLARE R2
// ========================================

const s3Client = new S3Client({

    region: 'auto',

    endpoint: process.env.R2_ENDPOINT,

    credentials: {

        accessKeyId:
            process.env.R2_ACCESS_KEY_ID,

        secretAccessKey:
            process.env.R2_SECRET_ACCESS_KEY

    }

});

// ========================================
// SUBTITLE CONVERTER
// ========================================

function decodeHtmlEntities(text) {
    const named = {
        amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
        nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' '
    };

    return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
        if (entity[0] === '#') {
            const value = entity[1].toLowerCase() === 'x'
                ? Number.parseInt(entity.slice(2), 16)
                : Number.parseInt(entity.slice(1), 10);
            if (!Number.isInteger(value) || value <= 0 || value > 0x10ffff ||
                (value >= 0xd800 && value <= 0xdfff)) return '';
            return String.fromCodePoint(value);
        }
        return Object.prototype.hasOwnProperty.call(named, entity.toLowerCase())
            ? named[entity.toLowerCase()]
            : match;
    });
}

function escapeVttPlainText(text) {
    return decodeHtmlEntities(String(text || '')
        .replace(/\0/g, '')
        .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ''))
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function parseHtmlAttributes(source) {
    const attributes = {};
    const pattern = /([a-z][a-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let match;
    while ((match = pattern.exec(source || ''))) {
        attributes[match[1].toLowerCase()] = decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? '').trim();
    }
    return attributes;
}

function safeCssColor(value) {
    const color = String(value || '').trim();
    if (!color || /[;{}<>"'\\]/.test(color)) return null;
    if (/^#[0-9a-f]{3,4}(?:[0-9a-f]{2})?$/i.test(color)) return color;
    if (/^(?:rgb|rgba|hsl|hsla)\([\d\s.,%+-]+\)$/i.test(color)) return color;
    if (/^[a-z]{1,24}$/i.test(color)) return color.toLowerCase();
    return null;
}

function safeCssFontFamily(value) {
    const family = String(value || '').trim().replace(/["'\\<>;{}]/g, '').replace(/\s+/g, ' ');
    if (!family || family.length > 100 || !/^[\p{L}\p{N} ,._-]+$/u.test(family)) return null;
    return `"${family}"`;
}

function safeCssFontSize(value) {
    const size = String(value || '').trim();
    if (/^\d+(?:\.\d+)?(?:px|pt|em|rem|%)$/i.test(size)) return size;
    // Legacy HTML <font size="1..7"> values are approximate relative sizes.
    const legacy = Number(size);
    const legacyMap = { 1: '0.75em', 2: '0.875em', 3: '1em', 4: '1.125em', 5: '1.5em', 6: '2em', 7: '3em' };
    return legacyMap[legacy] || null;
}

function parseStyleDeclarations(styleText) {
    const result = {};
    for (const declaration of String(styleText || '').split(';')) {
        const colon = declaration.indexOf(':');
        if (colon < 1) continue;
        const property = declaration.slice(0, colon).trim().toLowerCase();
        const value = declaration.slice(colon + 1).trim();
        if (property === 'color') {
            const safe = safeCssColor(value);
            if (safe) result.color = safe;
        } else if (property === 'background-color') {
            const safe = safeCssColor(value);
            if (safe) result['background-color'] = safe;
        } else if (property === 'font-family') {
            const safe = safeCssFontFamily(value.split(',')[0]);
            if (safe) result['font-family'] = safe;
        } else if (property === 'font-size') {
            const safe = safeCssFontSize(value);
            if (safe) result['font-size'] = safe;
        } else if (property === 'font-weight' && /^(?:normal|bold|[1-9]00)$/i.test(value)) {
            result['font-weight'] = value.toLowerCase();
        } else if (property === 'font-style' && /^(?:normal|italic|oblique)$/i.test(value)) {
            result['font-style'] = value.toLowerCase();
        } else if (property === 'text-decoration' && /^(?:none|underline|overline|line-through)(?:\s+(?:solid|double|dotted|dashed|wavy))*$/i.test(value)) {
            result['text-decoration'] = value.toLowerCase();
        } else if (property === 'opacity' && /^(?:0|1|0?\.\d+)$/.test(value)) {
            result.opacity = value;
        }
    }
    return result;
}

function createVttStyleRegistry() {
    const styles = new Map();
    return {
        add(declarations) {
            const entries = Object.entries(declarations || {}).sort(([a], [b]) => a.localeCompare(b));
            if (!entries.length) return null;
            const css = entries.map(([property, value]) => `${property}: ${value}`).join('; ');
            const className = `tipiz_${createHash('sha1').update(css).digest('hex').slice(0, 10)}`;
            styles.set(className, css);
            return className;
        },
        toStyleBlock() {
            if (!styles.size) return '';
            return 'STYLE\n' + [...styles.entries()]
                .map(([className, css]) => `::cue(.${className}) { ${css}; }`)
                .join('\n');
        }
    };
}

function assColorToCss(value) {
    const match = String(value || '').trim().match(/&H(?:[0-9A-F]{2})?([0-9A-F]{6})&?/i);
    if (!match) return null;
    const bgr = match[1];
    return `#${bgr.slice(4, 6)}${bgr.slice(2, 4)}${bgr.slice(0, 2)}`;
}

function applyAssOverrides(state, overrideText) {
    const commands = String(overrideText || '').match(/\\(?:1c|c|fs|fn|b|i|u|s|alpha|1a|r)(?:[^\\]*)/gi) || [];
    for (const command of commands) {
        const match = command.match(/^\\(1c|c|fs|fn|b|i|u|s|alpha|1a|r)(.*)$/i);
        if (!match) continue;
        const name = match[1].toLowerCase();
        const value = match[2].trim();
        if (name === 'r') {
            for (const key of Object.keys(state)) delete state[key];
        } else if (name === '1c' || name === 'c') {
            const color = assColorToCss(value);
            if (color) state.color = color;
        } else if (name === 'fs') {
            const size = safeCssFontSize(`${value}px`);
            if (size) state['font-size'] = size;
        } else if (name === 'fn') {
            const family = safeCssFontFamily(value);
            if (family) state['font-family'] = family;
        } else if (name === 'b') {
            if (/^-?\d+$/.test(value)) state['font-weight'] = Number(value) === 0 ? 'normal' : 'bold';
        } else if (name === 'i') {
            if (/^-?\d+$/.test(value)) state['font-style'] = Number(value) === 0 ? 'normal' : 'italic';
        } else if (name === 'u') {
            if (/^-?\d+$/.test(value)) state['text-decoration'] = Number(value) === 0 ? 'none' : 'underline';
        } else if (name === 's') {
            if (/^-?\d+$/.test(value)) state['text-decoration'] = Number(value) === 0 ? 'none' : 'line-through';
        } else if (name === 'alpha' || name === '1a') {
            const alpha = value.match(/&H([0-9A-F]{2})&?/i);
            if (alpha) state.opacity = String(Number((255 - parseInt(alpha[1], 16)) / 255).toFixed(3));
        }
    }
}

function fontTagDeclarations(attributes) {
    const declarations = {};
    const color = safeCssColor(attributes.color);
    if (color) declarations.color = color;
    const family = safeCssFontFamily(attributes.face);
    if (family) declarations['font-family'] = family;
    const size = safeCssFontSize(attributes.size);
    if (size) declarations['font-size'] = size;
    Object.assign(declarations, parseStyleDeclarations(attributes.style));
    return declarations;
}

/**
 * Convert common SRT/HTML/ASS styling into valid WebVTT cue markup.
 * Text, line breaks, bold/italic/underline and supported font styling are retained.
 */
function convertCueMarkupToVtt(rawText, styleRegistry) {
    const source = String(rawText || '')
        .replace(/\0/g, '')
        .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
    const tokenPattern = /(\{\\[^}]*\}|<\/?[a-z][^>]*>|<(?:\d{2}:)?\d{2}:\d{2}\.\d{3}>)/gi;
    const pieces = source.split(tokenPattern);
    const stack = [];
    const assState = {};
    const output = [];

    const emitText = text => {
        if (!text) return;
        const className = styleRegistry.add(assState);
        const escaped = escapeVttPlainText(text);
        output.push(className ? `<c.${className}>${escaped}</c>` : escaped);
    };

    for (const piece of pieces) {
        if (!piece) continue;
        if (/^\{\\[^}]*\}$/.test(piece)) {
            applyAssOverrides(assState, piece.slice(1, -1));
            continue;
        }

        // WebVTT inline timestamp tags are valid cue markup and must remain intact.
        if (/^<(?:\d{2}:)?\d{2}:\d{2}\.\d{3}>$/.test(piece)) {
            output.push(piece);
            continue;
        }

        const tagMatch = piece.match(/^<\s*(\/?)\s*([a-z][a-z0-9]*)\b([^>]*)>$/i);
        if (!tagMatch) {
            emitText(piece);
            continue;
        }
        const closing = Boolean(tagMatch[1]);
        const tagName = tagMatch[2].toLowerCase();
        const attrText = tagMatch[3] || '';

        if (closing) {
            const index = stack.map(item => item.name).lastIndexOf(tagName);
            if (index >= 0) {
                for (let i = stack.length - 1; i >= index; i--) output.push(stack[i].close);
                stack.length = index;
            }
            continue;
        }

        if (tagName === 'br') {
            output.push('\n');
            continue;
        }
        if (tagName === 'font' || tagName === 'span') {
            const attributes = parseHtmlAttributes(attrText);
            const declarations = tagName === 'font'
                ? fontTagDeclarations(attributes)
                : parseStyleDeclarations(attributes.style);
            const className = styleRegistry.add(declarations);
            if (className) {
                output.push(`<c.${className}>`);
                stack.push({ name: tagName, close: '</c>' });
            } else {
                stack.push({ name: tagName, close: '' });
            }
            continue;
        }
        if (tagName === 'b' || tagName === 'strong') {
            output.push('<b>'); stack.push({ name: tagName, close: '</b>' }); continue;
        }
        if (tagName === 'i' || tagName === 'em') {
            output.push('<i>'); stack.push({ name: tagName, close: '</i>' }); continue;
        }
        if (tagName === 'u') {
            output.push('<u>'); stack.push({ name: tagName, close: '</u>' }); continue;
        }
        if (tagName === 's' || tagName === 'strike' || tagName === 'del') {
            const className = styleRegistry.add({ 'text-decoration': 'line-through' });
            if (className) output.push(`<c.${className}>`);
            stack.push({ name: tagName, close: className ? '</c>' : '' });
            continue;
        }

        // Keep existing valid WebVTT cue tags (and inline timestamps) intact.
        if (tagName === 'c') {
            const classes = attrText.trim().replace(/^[.\s]+/, '').replace(/[^a-zA-Z0-9_-]/g, ' ')
                .trim().split(/\s+/).filter(Boolean).join('.');
            const open = classes ? `<c.${classes}>` : '<c>';
            output.push(open); stack.push({ name: 'c', close: '</c>' }); continue;
        }
        if (tagName === 'v' || tagName === 'lang') {
            const attribute = decodeHtmlEntities(attrText.trim()).replace(/[<>]/g, '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim();
            output.push(`<${tagName}${attribute ? ` ${attribute}` : ''}>`);
            stack.push({ name: tagName, close: `</${tagName}>` }); continue;
        }
        if (tagName === 'ruby' || tagName === 'rt') {
            output.push(`<${tagName}>`); stack.push({ name: tagName, close: `</${tagName}>` }); continue;
        }

        // Unknown HTML tags are removed, while their visible text is retained.
    }

    // Close any unclosed tags to avoid leaking formatting into the next cue.
    for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].close) output.push(stack[i].close);
    }
    return output.join('').replace(/[\t ]+\n/g, '\n').trim();
}

function addGeneratedStyleBlock(preCueBlocks, styleRegistry) {
    const generated = styleRegistry.toStyleBlock();
    if (generated) preCueBlocks.push(generated);
}


function normalizePromotionalText(text) {
    return String(text || '')
        .normalize('NFKC')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        // Strip common ASS/SSA override tags and HTML subtitle styling before
        // checking the visible words. This covers <font>, <i>, <b>, and {\...}.
        .replace(/\{\\[^}]*\}/g, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;|&ensp;|&emsp;|&thinsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/[\[({]\s*dot\s*[\])}]/gi, '.')
        .replace(/\s+dot\s+/gi, '.')
        .replace(/\s+/g, ' ')
        .trim();
}

function isPromotionalSubtitleCue(text) {
    const value = normalizePromotionalText(text);
    if (!value) return false;

    // Translator / subtitler credits. Match credit-style cue headings rather
    // than every occurrence of words such as "translation" in normal dialogue.
    const sinhalaCreditHeading = /^(?:මෙම\s*)?(?:සිංහල\s*)?උපසිරැසි\s*(?:ගැන්වීම|ගැන්වූයේ|ගැන්වූවේ|නිර්මාණය|සකස්\s*කළේ|පරිවර්තනය\s*කළේ|සංස්කරණය\s*කළේ)/i;
    const sinhalaCreditRights = /(?:පරිවර්තක(?:යාගේ|ගේ)?\s*අයිතිය|පරිවර්තන\s*අයිතිය|උපසිරැසි\s*අයිතිය|අයිතිය\s*(?:සුරකින්න|ආරක්ෂා\s*කරන්න))/i;
    const englishCreditHeading = /^(?:(?:sinhala\s+)?subtitles?\s*(?::|-)?\s*(?:translated\s+)?by\b|translated\s+(?:into\s+[a-z]+\s+)?by\b|translation\s+by\b|subtitle\s+translation\s+by\b|(?:subtitles?|captions?)\s+(?:provided|created|prepared|synced|edited|produced|released)\s+by\b)/i;
    const englishCreditRights = /\b(?:please\s+)?respect\s+(?:the\s+)?(?:translator'?s?|translators'?|translation|subtitler'?s?)\s+rights\b|\b(?:translator|translation|subtitle)\s+copyright\b|\ball\s+rights\s+reserved\b|\bcopyright\s*(?:©|\(c\))?\s*\d{4}\b/i;
    const sinhalaVideoDisclaimer = /(?:වීඩියෝ\s*පිටපත|වීඩියෝව).*(?:කිසිදු\s*)?වගකීමක්.*(?:අප\s*සතුව|අපි|අපට).*(?:නොමැත|නැත)/i;
    const englishVideoDisclaimer = /^(?:(?:we\s+)?(?:do\s+not|take\s+no|accept\s+no)\s+responsibility\s+(?:for|of)\s+(?:the\s+)?(?:video|copy|source)|no\s+responsibility\s+(?:is\s+)?(?:taken|accepted)\b)/i;

    if (sinhalaCreditHeading.test(value) || sinhalaCreditRights.test(value) ||
        englishCreditHeading.test(value) || englishCreditRights.test(value) ||
        sinhalaVideoDisclaimer.test(value) || englishVideoDisclaimer.test(value)) {
        return true;
    }

    // Subtitle-provider / release credits. These are commonly shown as a
    // full-screen opening card and are not part of the film dialogue.
    if (/^(?:these\s+)?subtitles?\s+(?:were\s+)?(?:provided|released|distributed|published|brought\s+to\s+you)\s+by\b/i.test(value) ||
        /^(?:මෙම\s*)?උපසිරැසි.*(?:අඩවිය|වෙබ්\s*අඩවිය).*(?:නිකුත්|ලබා\s*දුන්|බෙදා\s*හැර|ප්‍රකාශ)/i.test(value)) {
        return true;
    }

    // Known site name. Keep this list extensible for future additions.
    if (/\bupasirasi\.com\b/i.test(value)) return true;

    // A real URL or domain is a strong signal when it appears as a short
    // standalone credit/link, or alongside language that asks viewers to use it.
    const hasWebAddress = /(?:https?:\/\/|ftp:\/\/|www\.)?\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b(?:\/[a-z0-9._~:/?#\[\]@!$&'()*+,;=%-]*)?/i.test(value);
    const hasObviousUrl = /(?:https?:\/\/|ftp:\/\/|www\.)/i.test(value);

    const actionWords = /\b(?:visit|go\s+to|check\s+out|download|watch|stream|browse|open|join|follow|subscribe|like|share|support|find\s+us|join\s+us|get\s+it|available|exclusive|provided|brought\s+to\s+you|more\s+(?:movies|films|episodes|subtitles|updates)|present(?:s|ed)|powered)\b/i.test(value) ||
        /(?:පිවිසෙන්න|වෙත\s*යන්න|බලන්න\s*එන්න|නරඹන්න\s*එන්න|බාගත\s*කරගන්න|බාගන්න|ලබාගන්න|එකතු\s*වන්න|අනුගමනය\s*කරන්න|සබ්ස්ක්‍රයිබ්|ලයික්\s*කරන්න|ෆොලෝ\s*කරන්න|අපගේ\s*අඩවිය|අපේ\s*අඩවිය|වෙබ්\s*අඩවිය)/i.test(value);

    const onlineDestinations = /\b(?:website|web\s*site|site|channel|page|telegram|whatsapp|facebook|instagram|tiktok|youtube|discord|twitter|x\.com|viber|imo|messenger|patreon|streaming|app|group|platform|social\s+media|blog|forum|community|online)\b/i.test(value) ||
        /(?:වෙබ්\s*අඩවිය|අඩවිය|ටෙලිග්‍රෑම්|ෆේස්බුක්|වට්ස්ඇප්|යූටියුබ්|චැනල්|පේජ්|සමාජ\s*ජාල)/i.test(value);
    const hasSocialHandle = /@[a-z0-9_.]{3,}/i.test(value);

    const isBareWebAddress = /^[\s\"'(<]*((?:https?:\/\/|ftp:\/\/)?(?:www\.)?(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:\/[^\s]*)?)[\s\"')>.,]*$/i.test(value);

    // Direct links, bare domain watermarks and URLs promoted with a call to action.
    if (hasWebAddress && (
        hasObviousUrl ||
        isBareWebAddress ||
        actionWords ||
        onlineDestinations
    )) return true;

    // Social/community promotion: only remove when a call-to-action is tied
    // to an online platform, avoiding ordinary dialogue that merely names one.
    if (actionWords && (onlineDestinations || hasSocialHandle) && value.length <= 320) return true;

    // Sinhala subtitle-site advertising.
    if (/සිංහල\s*උපසිරැසි/i.test(value) &&
        /(?:බලන්න\s*එන්න|නරඹන්න|බලන්න)/i.test(value) &&
        value.length < 180) return true;

    // Common subtitle / movie-site advertising that names a brand without a URL.
    const subtitleOrMovieTopic = /\b(?:sinhala\s*)?(?:subtitles?|movies?|films?|episodes?|series)\b/i.test(value) ||
        /(?:සිංහල\s*උපසිරැසි|චිත්‍රපට|කතාමාලා|ටෙලිනාට්‍ය|උපසිරැසි)/i.test(value);
    const destinationLanguage = /\b(?:at|from|through|via|our|official)\b/i.test(value) ||
        /(?:අපගේ|අපේ|වෙත|වෙතින්|හරහා|තුළින්)/i.test(value);
    if (subtitleOrMovieTopic && actionWords && destinationLanguage && value.length <= 320) {
        return true;
    }

    return false;
}

function cleanVttSource(sourcePath) {
    if (!sourcePath || path.extname(sourcePath).toLowerCase() !== '.vtt') return sourcePath;

    const source = fs.readFileSync(sourcePath, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n');
    const lines = source.split('\n');
    const headerIndex = lines.findIndex(line => /^WEBVTT(?:\s|$)/i.test(line));
    if (headerIndex < 0) throw new Error('Invalid VTT file: WEBVTT header is missing.');

    // Keep the WEBVTT header and any header metadata exactly as supplied.
    let firstBlockIndex = lines.findIndex((line, index) => index > headerIndex && line.trim() === '');
    if (firstBlockIndex < 0) firstBlockIndex = lines.length;
    const header = lines.slice(0, firstBlockIndex).join('\n').trimEnd();
    const body = lines.slice(firstBlockIndex).join('\n').replace(/^\n+/, '');
    const blocks = body ? body.split(/\n{2,}/) : [];
    const styleRegistry = createVttStyleRegistry();
    const preCueBlocks = [];
    const cueBlocks = [];

    for (const block of blocks) {
        if (!block.trim()) continue;
        const blockLines = block.split('\n');
        if (/^STYLE(?:\s|$)/i.test(blockLines[0])) {
            preCueBlocks.push(block);
            continue;
        }
        if (/^(?:NOTE|REGION)(?:\s|$)/i.test(blockLines[0])) {
            preCueBlocks.push(block);
            continue;
        }

        const timingIndex = blockLines.findIndex(line =>
            /^\s*(?:\d{1,2}:)?\d{1,2}:\d{2}\.\d{1,3}\s+-->\s*(?:\d{1,2}:)?\d{1,2}:\d{2}\.\d{1,3}(?:\s|$)/.test(line)
        );
        if (timingIndex < 0) {
            // Preserve unrecognized metadata blocks instead of silently discarding them.
            preCueBlocks.push(block);
            continue;
        }

        const rawText = blockLines.slice(timingIndex + 1).join('\n').trim();
        if (!rawText || isPromotionalSubtitleCue(rawText)) continue;

        const leadingLines = blockLines.slice(0, timingIndex);
        const timingLine = blockLines[timingIndex];
        const convertedText = convertCueMarkupToVtt(rawText, styleRegistry);
        if (!convertedText) continue;
        cueBlocks.push([...leadingLines, timingLine, convertedText].join('\n'));
    }

    addGeneratedStyleBlock(preCueBlocks, styleRegistry);
    const output = [header, ...preCueBlocks, ...cueBlocks].filter(Boolean).join('\n\n');
    const cleanPath = `${sourcePath}.clean.vtt`;
    fs.writeFileSync(cleanPath, `${output}\n`, 'utf8');
    return cleanPath;
}

function convertSrtToVtt(sourcePath) {
    if (!sourcePath) return null;
    const extension = path.extname(sourcePath).toLowerCase();
    if (extension === '.vtt') return cleanVttSource(sourcePath);
    if (extension !== '.srt') return null;

    const srt = fs.readFileSync(sourcePath, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n')
        .trim();
    const styleRegistry = createVttStyleRegistry();
    const cues = srt.split(/\n{2,}/)
        .map(block => {
            const lines = block.split('\n');
            const index = lines.findIndex(line =>
                /^\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s+-->/.test(line)
            );
            if (index < 0) return null;

            const rawText = lines.slice(index + 1).join('\n').trim();
            if (!rawText || isPromotionalSubtitleCue(rawText)) return null;
            const parts = lines[index].split(/\s+-->\s+/);
            if (parts.length !== 2) return null;

            const normalizeTimestamp = value => {
                const timestamp = value.trim().replace(',', '.');
                const match = timestamp.match(/^(\d{2}:\d{2}:\d{2})\.(\d{1,3})$/);
                return match ? `${match[1]}.${match[2].padEnd(3, '0')}` : timestamp;
            };
            const start = normalizeTimestamp(parts[0]);
            const endParts = parts[1].trim().split(/\s+/);
            const end = normalizeTimestamp(endParts[0]);
            const settings = endParts.length > 1 ? ` ${endParts.slice(1).join(' ')}` : '';
            const timing = `${start} --> ${end}${settings}`;
            const convertedText = convertCueMarkupToVtt(rawText, styleRegistry);
            return convertedText ? `${timing}\n${convertedText}` : null;
        })
        .filter(Boolean);

    const styleBlock = styleRegistry.toStyleBlock();
    const output = ['WEBVTT', styleBlock, ...cues].filter(Boolean).join('\n\n');
    const vttPath = `${sourcePath}.vtt`;
    fs.writeFileSync(vttPath, `${output}\n`, 'utf8');
    return vttPath;
}

// ========================================
// VIDEO INFORMATION
// ========================================

function getVideoInfo(filePath) {

    const result = execFileSync(

        'ffprobe',

        [
            '-v',
            'error',

            '-show_entries',

            'format=format_name,duration:stream=index,codec_type,codec_name,profile',

            '-of',
            'json',

            filePath
        ],

        {
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024
        }

    );

    return JSON.parse(result);

}

// ========================================
// FFMPEG PROGRESS
// ========================================

function runFFmpeg(
    args,
    duration,
    updateStatus,
    label,
    signal
) {

    return new Promise((resolve, reject) => {

        const ffmpeg = spawn(
            'ffmpeg',
            args,
            {
                stdio: [
                    'ignore',
                    'pipe',
                    'pipe'
                ]
            }
        );

        let progressBuffer = '';
        let errorBuffer = '';

        ffmpeg.stdout.on('data', data => {

            progressBuffer += data.toString();

            const lines = progressBuffer.split('\n');

            progressBuffer = lines.pop();

            for (const line of lines) {

                if (!line.startsWith('out_time_ms=')) {
                    continue;
                }

                const value = Number(
                    line.slice('out_time_ms='.length)
                );

                if (
                    duration > 0 &&
                    Number.isFinite(value)
                ) {

                    const fraction = Math.max(
                        0,
                        Math.min(
                            1,
                            value / 1000000 / duration
                        )
                    );

                    updateStatus(
                        label,
                        30 + fraction * 35,
                        {
                            detail:
                                `${Math.round(fraction * 100)}% of video timeline`
                        }
                    );

                }

            }

        });

        ffmpeg.stderr.on('data', data => {

            errorBuffer += data.toString();

            if (errorBuffer.length > 12000) {
                errorBuffer = errorBuffer.slice(-12000);
            }

        });

        const abort = () => {
            ffmpeg.kill('SIGKILL');
            reject(new Error('Job cancelled'));
        };

        if (signal?.aborted) {
            abort();
            return;
        }

        signal?.addEventListener('abort', abort, { once: true });

        ffmpeg.on('error', reject);

        ffmpeg.on('close', code => {
            signal?.removeEventListener('abort', abort);

            if (code === 0) {
                resolve();
            } else {

                reject(
                    new Error(
                        `FFmpeg exited with code ${code}: ` +
                        errorBuffer.slice(-2500)
                    )
                );

            }

        });

    });

}

// ========================================
// STREAM PROGRESS
// ========================================

function makeProgressTransform(total, onProgress) {

    let loaded = 0;

    return new Transform({

        transform(chunk, enc, cb) {

            loaded += chunk.length;

            onProgress(
                loaded,
                total || null
            );

            cb(null, chunk);

        }

    });

}

// ========================================
// R2 UPLOAD
// ========================================

async function uploadR2(
    filePath,
    key,
    contentType,
    onProgress,
    signal
) {

    const size = fs.statSync(filePath).size;

    let loaded = 0;

    let lastAt = Date.now();
    let lastLoaded = 0;

    const meter = new Transform({

        transform(chunk, enc, cb) {

            loaded += chunk.length;

            const now = Date.now();

            const speed =
                now - lastAt >= 1000
                    ? (
                        (loaded - lastLoaded) /
                        ((now - lastAt) / 1000)
                    )
                    : null;

            onProgress(
                loaded,
                size,
                speed
            );

            if (now - lastAt >= 1000) {

                lastAt = now;
                lastLoaded = loaded;

            }

            cb(null, chunk);

        }

    });

    await s3Client.send(

        new PutObjectCommand({

            Bucket: process.env.R2_BUCKET_NAME,

            Key: key,

            Body: fs.createReadStream(filePath).pipe(meter),

            ContentLength: size,

            ContentType: contentType,

        }, {
            abortSignal: signal
        })

    );

    onProgress(size, size, 0);

}

// ========================================
// MAIN PROCESS
// ========================================

async function processVideo(jobData) {

    const {
        title,
        url,
        subtitle1,
        subtitle2,
        signal
    } = jobData;

    const updateStatus =
        typeof jobData.updateStatus === 'function'
            ? jobData.updateStatus
            : () => {};

    const tempDir = path.join(
        __dirname,
        'temp'
    );

    fs.mkdirSync(tempDir, {
        recursive: true
    });

    const id = randomUUID();

    const rawPath = path.join(
        tempDir,
        `raw_${id}.bin`
    );

    const outPath = path.join(
        tempDir,
        `out_${id}.mp4`
    );

    const thumbPath = path.join(
        tempDir,
        `thumb_${id}.jpg`
    );

    let sub1Vtt = null;
    let sub2Vtt = null;

    let permanentId = null;
    let telegramFileId = null;

    let completed = false;

    try {

        console.log(`\n[Job Started] ${title}`);

        // ========================================
        // 1. DOWNLOAD
        // ========================================

        updateStatus(
            'Downloading video',
            0,
            {
                detail: 'Connecting to source…',
                speed: null
            }
        );

        const response = await axios({

            url,

            method: 'GET',

            signal,

            responseType: 'stream',

            headers: {
                'User-Agent': 'Mozilla/5.0'
            },

            maxContentLength: Infinity,

            maxBodyLength: Infinity,

            timeout: 0,

            validateStatus: status =>
                status >= 200 && status < 300

        });

        const total =
            Number(response.headers['content-length']) ||
            null;

        let lastAt = Date.now();
        let lastBytes = 0;

        const meter = makeProgressTransform(
            total,

            (loaded, expected) => {

                const now = Date.now();

                let speed = null;

                if (now - lastAt >= 1000) {

                    speed =
                        (loaded - lastBytes) /
                        ((now - lastAt) / 1000);

                    lastAt = now;
                    lastBytes = loaded;

                }

                updateStatus(
                    'Downloading video',

                    expected
                        ? 25 * loaded / expected
                        : null,

                    {
                        loadedBytes: loaded,
                        totalBytes: expected,
                        speed
                    }
                );

            }
        );

        await pipeline(
            response.data,
            meter,
            fs.createWriteStream(rawPath)
        );

        updateStatus(
            'Download complete — checking codecs',
            26,
            {
                loadedBytes: fs.statSync(rawPath).size,
                totalBytes: fs.statSync(rawPath).size,
                speed: 0
            }
        );

        // ========================================
        // 2. CHECK VIDEO CODECS
        // ========================================

        const info = getVideoInfo(rawPath);

        const video = info.streams.find(
            s => s.codec_type === 'video'
        );

        const audio = info.streams.find(
            s => s.codec_type === 'audio'
        );

        if (!video) {
            throw new Error(
                'No video stream found in downloaded file.'
            );
        }

        const duration =
            Number(info.format.duration) || 0;

        const isMp4 =
            (info.format.format_name || '')
                .split(',')
                .includes('mp4');

        const isH264 =
            video.codec_name === 'h264';

        const isAacLc =
            audio?.codec_name === 'aac' &&
            audio?.profile === 'LC';

        let mode;

        // ========================================
        // 3. CONVERSION
        // ========================================

        if (isMp4 && isH264 && isAacLc) {

            mode = 'ORIGINAL_COPY';

            updateStatus(
                'Compatible H.264/AAC MP4 — keeping original quality',
                65,
                {
                    detail: 'No re-encoding required'
                }
            );

            await pipeline(
                fs.createReadStream(rawPath),
                fs.createWriteStream(outPath)
            );

        } else {

            mode =
                isMp4 && isH264
                    ? 'AUDIO_ONLY'
                    : 'FULL_CONVERSION';

            const args = [
                '-y',
                '-i',
                rawPath,
                '-map',
                '0:v:0',
                '-map',
                '0:a:0?'
            ];

            if (mode === 'AUDIO_ONLY') {

                args.push(
                    '-c:v',
                    'copy'
                );

            } else {

                args.push(
                    '-c:v',
                    'libx264',
                    '-preset',
                    'medium',
                    '-crf',
                    '23',
                    '-threads',
                    '2'
                );

            }

            args.push(
                '-c:a',
                'aac',
                '-profile:a',
                'aac_low',
                '-b:a',
                '192k',
                '-ac',
                '2',
                '-ar',
                '48000',
                '-movflags',
                '+faststart',
                '-progress',
                'pipe:1',
                '-nostats',
                outPath
            );

            await runFFmpeg(
                args,
                duration,
                updateStatus,

                mode === 'AUDIO_ONLY'
                    ? 'Converting audio to AAC'
                    : 'Converting video to H.264 MP4',
                signal
            );

        }

        if (
            !fs.existsSync(outPath) ||
            fs.statSync(outPath).size === 0
        ) {
            throw new Error(
                'Output MP4 was not created or is empty.'
            );
        }

        const fileSize = fs.statSync(outPath).size;
        fs.unlinkSync(rawPath);

        console.log(
            `Processing mode: ${mode}; output ${(fileSize / 1048576).toFixed(2)} MB`
        );

        permanentId = randomUUID();

        const r2Key = `videos/${permanentId}.mp4`;

        // ========================================
        // 4. SUBTITLE CONVERSION
        // ========================================

        sub1Vtt = convertSrtToVtt(subtitle1);

        sub2Vtt = convertSrtToVtt(subtitle2);

        // ========================================
        // 5. R2 VIDEO UPLOAD
        // ========================================

        updateStatus(
            'Uploading video to Cloudflare R2',
            66,
            {
                detail: 'Preparing upload'
            }
        );

        await uploadR2(
            outPath,
            r2Key,
            'video/mp4',

            (loaded, totalBytes, speed) => {

                updateStatus(
                    'Uploading video to Cloudflare R2',

                    totalBytes
                        ? 66 + 17 * loaded / totalBytes
                        : null,

                    {
                        loadedBytes: loaded,
                        totalBytes,
                        speed
                    }
                );

            },
            signal
        );

        updateStatus(
            'R2 video upload complete',
            84
        );

        // ========================================
        // 6. SUBTITLE UPLOAD
        // ========================================

        const subtitleTasks = [

            {
                file: sub1Vtt,
                key: `subtitles/${permanentId}_sin.vtt`,
                label: 'Sinhala subtitle'
            },

            {
                file: sub2Vtt,
                key: `subtitles/${permanentId}_eng.vtt`,
                label: 'English subtitle'
            }

        ].filter(item =>
            item.file && fs.existsSync(item.file)
        );

        for (
            let i = 0;
            i < subtitleTasks.length;
            i++
        ) {

            const task = subtitleTasks[i];

            updateStatus(
                `Uploading ${task.label}`,
                84 + (
                    i / Math.max(1, subtitleTasks.length)
                ) * 4
            );

            await uploadR2(
                task.file,
                task.key,
                'text/vtt',

                (loaded, totalBytes, speed) => {

                    const base =
                        84 + (
                            i / Math.max(1, subtitleTasks.length)
                        ) * 4;

                    updateStatus(
                        `Uploading ${task.label}`,

                        totalBytes
                            ? base + (
                                4 * (loaded / totalBytes) /
                                Math.max(1, subtitleTasks.length)
                            )
                            : null,

                        {
                            loadedBytes: loaded,
                            totalBytes,
                            speed
                        }
                    );

                },
                signal
            );

        }

        // ========================================
        // 7. TELEGRAM UPLOAD
        // ========================================

        if (
            fileSize < 1.95 * 1024 ** 3 &&
            process.env.TG_BOT_TOKEN &&
            process.env.TG_CHAT_ID
        ) {

            updateStatus(
                'Preparing Telegram upload',
                89
            );

            try {

                try {

                    execFileSync(
                        'ffmpeg',

                        [
                            '-y',
                            '-ss',
                            '00:00:05',
                            '-i',
                            outPath,
                            '-vframes',
                            '1',
                            '-vf',
                            'scale=320:-2',
                            '-q:v',
                            '5',
                            thumbPath
                        ],

                        {
                            stdio: 'ignore'
                        }
                    );

                } catch (_) {
                    // Thumbnail is optional.
                }

                const form = new FormData();

                form.append(
                    'chat_id',
                    process.env.TG_CHAT_ID
                );

                form.append(
                    'video',
                    fs.createReadStream(outPath),
                    {
                        filename: `${permanentId}.mp4`,
                        contentType: 'video/mp4'
                    }
                );

                form.append(
                    'caption',
                    `🎬 ${title}\nID: ${permanentId}`
                );

                form.append(
                    'supports_streaming',
                    'true'
                );

                if (fs.existsSync(thumbPath)) {

                    form.append(
                        'thumbnail',
                        fs.createReadStream(thumbPath)
                    );

                }

                if (duration > 0) {

                    form.append(
                        'duration',
                        String(Math.round(duration))
                    );

                }

                const tgUrl =
                    process.env.TG_API_BASE_URL ||
                    'http://localhost:8081';

                const tgRes = await axios.post(

                    `${tgUrl}/bot${process.env.TG_BOT_TOKEN}/sendVideo`,

                    form,

                    {
                        headers: form.getHeaders(),

                        maxBodyLength: Infinity,

                        maxContentLength: Infinity,

                        signal,

                        timeout: 0,

                        onUploadProgress: event => {

                            updateStatus(
                                'Uploading to Telegram',

                                event.total
                                    ? 89 + 8 * event.loaded / event.total
                                    : null,

                                {
                                    loadedBytes: event.loaded,
                                    totalBytes: event.total || null
                                }
                            );

                        }

                    }

                );

                telegramFileId =
                    tgRes.data?.result?.video?.file_id ||
                    null;

                updateStatus(
                    'Telegram upload complete',
                    97
                );

            } catch (e) {

                const responseData = e.response?.data;
                const telegramError = String(
                    responseData?.description ||
                    (typeof responseData === 'string'
                        ? responseData
                        : responseData
                            ? JSON.stringify(responseData)
                            : e.message) ||
                    'Telegram upload failed.'
                ).slice(0, 1000);

                console.error(
                    `Telegram upload failed (HTTP ${e.response?.status || 'no response'}):`,
                    telegramError
                );

                updateStatus(
                    'Telegram upload failed — continuing with database sync',
                    97,
                    {
                        detail: telegramError
                    }
                );

            }

        } else {

            updateStatus(

                fileSize >= 1.95 * 1024 ** 3
                    ? 'Telegram skipped (file exceeds configured size limit)'
                    : 'Telegram not configured — skipped',

                97

            );

        }

        // ========================================
        // 8. DATABASE SYNC
        // ========================================

        updateStatus(
            'Syncing video record to database',
            98
        );

        const syncUrl =
            `${process.env.CF_API_URL || 'https://tipiz.moviezonee.workers.dev'}/api/vps/sync`;

        const syncRes = await axios.post(

            syncUrl,

            {
                uuid: permanentId,
                title,
                r2_key: r2Key,
                telegram_file_id: telegramFileId,
                source_type: 'r2'
            },

            {
                headers: {
                    Authorization:
                        `Bearer ${process.env.CF_VPS_API_KEY}`
                },

                timeout: 60000,
                signal
            }

        );

        if (
            syncRes.status < 200 ||
            syncRes.status >= 300
        ) {
            throw new Error(
                `Database sync failed with HTTP ${syncRes.status}`
            );
        }

        console.log(
            `[Job Completed] ${title} (${permanentId})`
        );

        completed = true;

        return {
            permanentId,
            r2Key,
            telegramFileId
        };

    } catch (err) {

        console.error(
            `[Job Failed] ${title}:`,
            err.message
        );

        throw err;

    } finally {

        // ========================================
        // 9. CLEANUP
        // ========================================

        const cleanup = [
            rawPath,
            outPath,
            thumbPath
        ];

        // Failed job retry එකට subtitles තබාගන්නවා.
        if (completed) {

            cleanup.push(
                subtitle1,
                subtitle2
            );

            if (
                subtitle1 &&
                sub1Vtt &&
                subtitle1 !== sub1Vtt
            ) {
                cleanup.push(sub1Vtt);
            }

            if (
                subtitle2 &&
                sub2Vtt &&
                subtitle2 !== sub2Vtt
            ) {
                cleanup.push(sub2Vtt);
            }

        }

        for (const file of cleanup) {

            if (file && fs.existsSync(file)) {

                try {

                    fs.unlinkSync(file);

                } catch (e) {

                    console.error(
                        `Cleanup failed for ${file}:`,
                        e.message
                    );

                }

            }

        }

    }

}

// ========================================
// EXPORT
// ========================================

module.exports = {
    processVideo,
    convertSrtToVtt,
    isPromotionalSubtitleCue
};