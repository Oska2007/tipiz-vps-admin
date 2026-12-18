const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isPromotionalSubtitleCue, convertSrtToVtt } = require('../worker');

test('removes known and arbitrary website links', () => {
    assert.equal(isPromotionalSubtitleCue('සිංහල උපසිරැසි එක්ක ෆිල්ම් බලන්න Upasirasi.Com'), true);
    assert.equal(isPromotionalSubtitleCue('Visit https://another-subtitles.example for new releases'), true);
    assert.equal(isPromotionalSubtitleCue('www.moviehub.lk'), true);
    assert.equal(isPromotionalSubtitleCue('moviehub dot com'), true);
});

test('removes English and Sinhala website calls to action without a URL', () => {
    assert.equal(isPromotionalSubtitleCue('Visit our website for the latest movies'), true);
    assert.equal(isPromotionalSubtitleCue('Download Sinhala subtitles from MovieLanka'), true);
    assert.equal(isPromotionalSubtitleCue('තවත් චිත්‍රපට බලන්න අපගේ වෙබ් අඩවියට පිවිසෙන්න'), true);
    assert.equal(isPromotionalSubtitleCue('සිංහල උපසිරැසි බලන්න එන්න'), true);
});

test('removes social-channel promotions and handles', () => {
    assert.equal(isPromotionalSubtitleCue('Join our Telegram channel for new uploads'), true);
    assert.equal(isPromotionalSubtitleCue('Follow us on Facebook and Instagram'), true);
    assert.equal(isPromotionalSubtitleCue('Subscribe for updates @moviehub'), true);
});


test('removes Sinhala translator credits even when wrapped in ASS and HTML styling', () => {
    const formattedCredit = String.raw`{\fs 12\}<font color="#00ffef"> සිංහල උපසිරැසි ගැන්වීම
 {\fs15\1a&HFF&\3c&H0DFF0D&t(\3c&H1313FF&)} ප්‍රබුද්ධ කේසර විතානගේ
{\blur3\fs10\1a&HFF&\3c&H1313FF&\}කරුණාකර පරිවර්තක අයිතිය සුරකින්න.</font>`;

    assert.equal(isPromotionalSubtitleCue(formattedCredit), true);
    assert.equal(
        isPromotionalSubtitleCue('සිංහල උපසිරැසි ගැන්වීම - ප්‍රබුද්ධ කේසර විතානගේ'),
        true
    );
});

test('removes English translator credits, subtitle-provider credits and copyright cards', () => {
    assert.equal(isPromotionalSubtitleCue('Subtitles by John Smith'), true);
    assert.equal(isPromotionalSubtitleCue('Translated into Sinhala by Jane Doe'), true);
    assert.equal(isPromotionalSubtitleCue('Subtitle translation by Alex'), true);
    assert.equal(isPromotionalSubtitleCue('Subtitles provided by MovieSubs'), true);
    assert.equal(isPromotionalSubtitleCue("Please respect the translator's rights."), true);
    assert.equal(isPromotionalSubtitleCue('Copyright (C) 2025 All rights reserved'), true);
});

test('removes Sinhala subtitle-provider release cards', () => {
    assert.equal(
        isPromotionalSubtitleCue('මෙම උපසිරැසි අපගේ වෙබ් අඩවියෙන් නොමිලේ නිකුත් කරන ලදී.'),
        true
    );
    assert.equal(
        isPromotionalSubtitleCue('කරුණාකර පරිවර්තක අයිතිය සුරකින්න.'),
        true
    );
    assert.equal(
        isPromotionalSubtitleCue('වීඩියෝ පිටපත ගැන කිසිදු වගකීමක් අප සතුව නොමැත.'),
        true
    );
});

test('does not remove ordinary dialogue that merely mentions a site or platform', () => {
    assert.equal(isPromotionalSubtitleCue('Did you see it on Facebook?'), false);
    assert.equal(isPromotionalSubtitleCue('The website is closed today.'), false);
    assert.equal(isPromotionalSubtitleCue('Follow me, I know where he is.'), false);
    assert.equal(isPromotionalSubtitleCue('Watch the movie with me tonight.'), false);
    assert.equal(isPromotionalSubtitleCue('Someone wrote that the subtitles were by John on the poster.'), false);
    assert.equal(isPromotionalSubtitleCue('Dr. Smith, are you coming?'), false);
});

test('SRT conversion removes only the promotional cue and keeps other timestamps', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-subtitle-test-'));
    const sourcePath = path.join(tempDir, 'sample.srt');
    const input = [
        '1\n00:00:01,000 --> 00:00:03,000\nHello there.',
        '2\n00:00:04,000 --> 00:00:06,000\nVisit https://other-site.example for more subtitles.',
        '3\n00:00:07,000 --> 00:00:09,000\nසිංහල උපසිරැසි ගැන්වීම - ප්‍රබුද්ධ කේසර විතානගේ',
        '4\n00:00:10,000 --> 00:00:12,000\nWe should leave now.'
    ].join('\n\n');

    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const resultPath = convertSrtToVtt(sourcePath);
        const result = fs.readFileSync(resultPath, 'utf8');

        assert.match(result, /00:00:01\.000 --> 00:00:03\.000/);
        assert.match(result, /00:00:10\.000 --> 00:00:12\.000/);
        assert.doesNotMatch(result, /other-site\.example|ප්‍රබුද්ධ කේසර/i);
        assert.equal((result.match(/ --> /g) || []).length, 2);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});



test('VTT conversion removes styled Sinhala provider and translator cards but preserves dialogue timestamps', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-credit-vtt-test-'));
    const sourcePath = path.join(tempDir, 'credits.vtt');
    const input = [
        'WEBVTT',
        '',
        '00:00:00.203 --> 00:00:28.773',
        '<font color="#6cff35"> මෙම උපසිරැසි</font> <font color="#0effe0" face="Adobe Song Std L">www.baiscopelk.com</font><font color="#6cff35">අඩවියෙන් නොමිලේ නිකුත් කරන ලදී.',
        'වීඩියෝ පිටපත ගැන කිසිදු වගකීමක් අප සතුව නොමැත.</font>',
        '',
        '00:00:42.177 --> 00:00:56.158',
        String.raw`{\fs 12\}<font color="#00ffef"> සිංහල උපසිරැසි ගැන්වීම`,
        String.raw`{\fs15\1a&HFF&\3c&H0DFF0D&t(\3c&H1313FF&)} ප්‍රබුද්ධ කේසර විතානගේ`,
        String.raw`{\blur3\fs10\1a&HFF&\3c&H1313FF&\}කරුණාකර පරිවර්තක අයිතිය සුරකින්න.</font>`,
        '',
        '00:01:00.000 --> 00:01:03.000',
        'අපි දැන් යමු.'
    ].join('\n');

    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const resultPath = convertSrtToVtt(sourcePath);
        const result = fs.readFileSync(resultPath, 'utf8');

        assert.doesNotMatch(result, /baiscopelk|ප්‍රබුද්ධ කේසර|පරිවර්තක අයිතිය/i);
        assert.match(result, /00:01:00\.000 --> 00:01:03\.000/);
        assert.match(result, /අපි දැන් යමු\./);
        assert.equal((result.match(/ --> /g) || []).length, 1);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('VTT conversion removes promotional cues and preserves remaining timestamps', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-vtt-test-'));
    const sourcePath = path.join(tempDir, 'sample.vtt');
    const input = [
        'WEBVTT',
        '',
        '00:00:01.000 --> 00:00:03.000',
        'I know what you mean.',
        '',
        '00:00:04.000 --> 00:00:06.000',
        'Visit www.another-site.example for more movies.',
        '',
        '00:00:07.000 --> 00:00:09.000',
        'Let us go.'
    ].join('\n');

    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const resultPath = convertSrtToVtt(sourcePath);
        const result = fs.readFileSync(resultPath, 'utf8');

        assert.match(result, /00:00:01\.000 --> 00:00:03\.000/);
        assert.match(result, /00:00:07\.000 --> 00:00:09\.000/);
        assert.doesNotMatch(result, /another-site\.example/i);
        assert.equal((result.match(/ --> /g) || []).length, 2);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('SRT conversion preserves font colors, face, size and basic emphasis as WebVTT styles', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-vtt-colors-test-'));
    const sourcePath = path.join(tempDir, 'styled.srt');
    const input = [
        '1\n00:00:01,000 --> 00:00:03,000\n<font color="#6cff35" face="Adobe Song Std L" size="4">කොළ පාට</font> සහ <b>Bold</b> <i>Italic</i> <u>Underline</u>',
        '2\n00:00:04,000 --> 00:00:06,000\n<span style="color: #ff0000; font-size: 20px">Red text</span>'
    ].join('\n\n');

    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const resultPath = convertSrtToVtt(sourcePath);
        const result = fs.readFileSync(resultPath, 'utf8');

        assert.match(result, /^WEBVTT/m);
        assert.match(result, /::cue\(\.tipiz_[a-f0-9]{10}\) \{[^}]*color: #6cff35;/i);
        assert.match(result, /font-family: "Adobe Song Std L"/);
        assert.match(result, /font-size: 1\.125em/);
        assert.match(result, /<b>Bold<\/b>/);
        assert.match(result, /<i>Italic<\/i>/);
        assert.match(result, /<u>Underline<\/u>/);
        assert.match(result, /color: #ff0000/);
        assert.match(result, /00:00:01\.000 --> 00:00:03\.000/);
        assert.match(result, /00:00:04\.000 --> 00:00:06\.000/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('SRT conversion maps common ASS color and font overrides to VTT classes', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-ass-colors-test-'));
    const sourcePath = path.join(tempDir, 'ass-style.srt');
    const input = String.raw`1
00:00:01,000 --> 00:00:03,000
{\1c&H0035FF&\fs24\b1}ASS styled text{\r} normal text`;

    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const resultPath = convertSrtToVtt(sourcePath);
        const result = fs.readFileSync(resultPath, 'utf8');
        assert.match(result, /color: #ff3500/i);
        assert.match(result, /font-size: 24px/i);
        assert.match(result, /font-weight: bold/i);
        assert.match(result, /ASS styled text/);
        assert.match(result, /normal text/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('VTT cleaning preserves existing STYLE blocks, cue classes, identifiers and cue settings', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-existing-vtt-style-test-'));
    const sourcePath = path.join(tempDir, 'styled.vtt');
    const input = [
        'WEBVTT - source captions',
        '',
        'STYLE',
        '::cue(.gold) { color: gold; }',
        '',
        'dialogue-1',
        '00:00:01.000 --> 00:00:03.000 position:50% align:middle',
        '<c.gold>Golden text</c> and <b>bold</b>',
        '',
        'promo-1',
        '00:00:04.000 --> 00:00:06.000',
        'Visit https://bad-site.example now',
        '',
        'dialogue-2',
        '00:00:07.000 --> 00:00:09.000',
        'Last <00:00:08.000>word'
    ].join('\n');

    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const resultPath = convertSrtToVtt(sourcePath);
        const result = fs.readFileSync(resultPath, 'utf8');
        assert.match(result, /WEBVTT - source captions/);
        assert.match(result, /::cue\(\.gold\) \{ color: gold; \}/);
        assert.match(result, /dialogue-1\n00:00:01\.000 --> 00:00:03\.000 position:50% align:middle/);
        assert.match(result, /<c\.gold>Golden text<\/c> and <b>bold<\/b>/);
        assert.match(result, /<00:00:08\.000>word/);
        assert.doesNotMatch(result, /bad-site\.example|promo-1/);
        assert.equal((result.match(/ --> /g) || []).length, 2);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('VTT HTML font styling is converted to a WebVTT STYLE block without changing dialogue timing', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-vtt-html-font-test-'));
    const sourcePath = path.join(tempDir, 'font.vtt');
    const input = [
        'WEBVTT',
        '',
        '00:00:01.000 --> 00:00:03.000',
        '<font color="#00ffef" face="Adobe Song Std L">සයන් පාට</font>',
        '',
        '00:00:04.000 --> 00:00:06.000',
        'Normal dialogue'
    ].join('\n');

    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const resultPath = convertSrtToVtt(sourcePath);
        const result = fs.readFileSync(resultPath, 'utf8');
        assert.match(result, /color: #00ffef/i);
        assert.match(result, /font-family: "Adobe Song Std L"/);
        assert.match(result, /<c\.tipiz_[a-f0-9]{10}>සයන් පාට<\/c>/);
        assert.match(result, /00:00:01\.000 --> 00:00:03\.000/);
        assert.match(result, /00:00:04\.000 --> 00:00:06\.000/);
        assert.match(result, /Normal dialogue/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('SRT one- and two-digit millisecond timestamps are normalized without changing their time values', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-vtt-ms-test-'));
    const sourcePath = path.join(tempDir, 'milliseconds.srt');
    const input = [
        '1\n00:00:01,1 --> 00:00:02,12\nFirst cue',
        '2\n00:00:03,123 --> 00:00:04,4\nSecond cue'
    ].join('\n\n');
    try {
        fs.writeFileSync(sourcePath, input, 'utf8');
        const result = fs.readFileSync(convertSrtToVtt(sourcePath), 'utf8');
        assert.match(result, /00:00:01\.100 --> 00:00:02\.120/);
        assert.match(result, /00:00:03\.123 --> 00:00:04\.400/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});
