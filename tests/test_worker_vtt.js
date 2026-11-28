'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// Stub external services so subtitle parser tests need only Node's built-ins.
const originalLoad = Module._load;
class DummyS3Client { async send() { return {}; } }
class DummyCommand { constructor(input) { this.input = input; } }
Module._load = function(request, parent, isMain) {
    if (request === 'axios') return async () => ({ data: {} });
    if (request === 'form-data') return class FormData {};
    if (request === '@aws-sdk/client-s3') {
        return {
            S3Client: DummyS3Client,
            PutObjectCommand: DummyCommand,
            DeleteObjectCommand: DummyCommand
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

const worker = require('../worker');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tipiz-worker-vtt-'));

try {
    const srt = path.join(tempRoot, 'two-cues.srt');
    fs.writeFileSync(srt,
        '1\r\n00:00:01,000 --> 00:00:02,500\r\nHello there.\r\n\r\n' +
        '2\r\n00:00:03,000 --> 00:00:04,000\r\nHow are you?\r\n', 'utf8');
    const srtCues = worker.parseSubtitleFile(srt);
    assert.equal(srtCues.length, 2);
    assert.equal(srtCues[0].start, '00:00:01.000');

    const converted = worker.convertSubtitleToVtt(srt);
    const convertedText = fs.readFileSync(converted, 'utf8');
    assert.ok(convertedText.startsWith('WEBVTT\n\n'));
    assert.ok(convertedText.includes('00:00:01.000 --> 00:00:02.500'));
    assert.ok(convertedText.includes('Hello there.'));
    fs.rmSync(converted, { force: true });

    const vtt = path.join(tempRoot, 'already.vtt');
    fs.writeFileSync(vtt,
        'WEBVTT\n\nchapter-1\n00:00:05.000 --> 00:00:06.200\n<i>Good morning.</i>\n', 'utf8');
    assert.equal(worker.parseSubtitleFile(vtt).length, 1);

    const blank = path.join(tempRoot, 'blank.vtt');
    fs.writeFileSync(blank, 'WEBVTT\n\n', 'utf8');
    assert.throws(() => worker.parseSubtitleFile(blank), /empty|No valid subtitle cues/i);

    const badTiming = path.join(tempRoot, 'bad.srt');
    fs.writeFileSync(badTiming, '1\n00:00:03,000 --> 00:00:01,000\nBad timing\n', 'utf8');
    assert.throws(() => worker.parseSubtitleFile(badTiming), /end time must be after start/i);

    console.log('Worker VTT tests passed.');
} finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    Module._load = originalLoad;
}
