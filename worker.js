'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const FormData = require('form-data');
const { randomUUID } = require('crypto');
const {
    S3Client,
    PutObjectCommand,
    DeleteObjectCommand
} = require('@aws-sdk/client-s3');

const ROOT = __dirname;
const TEMP_DIR = path.join(ROOT, 'temp');
const PYTHON = process.env.PYTHON_BIN || path.join(ROOT, '.venv', 'bin', 'python');
const AI_SCRIPT = path.join(ROOT, 'subtitle_ai.py');

fs.mkdirSync(TEMP_DIR, { recursive: true });

let s3Client = null;
function getS3Client() {
    const required = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME'];
    const missing = required.filter((key) => !process.env[key]);
    if (missing.length) {
        throw new Error(`Cloudflare R2 configuration missing: ${missing.join(', ')}`);
    }
    if (!s3Client) {
        s3Client = new S3Client({
            region: 'auto',
            endpoint: process.env.R2_ENDPOINT,
            forcePathStyle: true,
            credentials: {
                accessKeyId: process.env.R2_ACCESS_KEY_ID,
                secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
            }
        });
    }
    return s3Client;
}

function getVideoInfo(filePath) {
    const output = execFileSync('ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=format_name,duration:stream=index,codec_type,codec_name,profile',
        '-of', 'json',
        filePath
    ], {
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: 120000
    });
    return JSON.parse(output);
}

function runFFmpeg(args, duration, updateStatus, label) {
    return new Promise((resolve, reject) => {
        const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdoutBuffer = '';
        let stderrBuffer = '';
        let settled = false;

        child.stdout.on('data', (chunk) => {
            stdoutBuffer += chunk.toString();
            const lines = stdoutBuffer.split('\n');
            stdoutBuffer = lines.pop() || '';
            for (const line of lines) {
                if (!line.startsWith('out_time_ms=')) continue;
                const elapsed = Number(line.slice('out_time_ms='.length)) / 1_000_000;
                if (duration > 0 && Number.isFinite(elapsed)) {
                    const ratio = Math.max(0, Math.min(1, elapsed / duration));
                    updateStatus(label, 25 + ratio * 37, {
                        detail: `${Math.round(ratio * 100)}% of media timeline`
                    });
                }
            }
        });

        child.stderr.on('data', (chunk) => {
            stderrBuffer += chunk.toString();
            if (stderrBuffer.length > 16000) stderrBuffer = stderrBuffer.slice(-16000);
        });
        child.once('error', (error) => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        });
        child.once('close', (code, signal) => {
            if (settled) return;
            settled = true;
            if (code === 0) return resolve();
            reject(new Error(`FFmpeg failed (exit=${code}, signal=${signal || 'none'}): ${stderrBuffer.slice(-3500)}`));
        });
    });
}

function toVttTimestamp(value) {
    const input = String(value || '').trim().replace(',', '.');
    const match = input.match(/^(?:(\d{1,}):)?(\d{2}):(\d{2})\.(\d{1,3})$/);
    if (!match) throw new Error(`Invalid subtitle timestamp: ${value}`);
    const hours = String(Number(match[1] || 0)).padStart(2, '0');
    const minutes = match[2];
    const seconds = match[3];
    const millis = match[4].padEnd(3, '0');
    return `${hours}:${minutes}:${seconds}.${millis}`;
}

function parseSubtitleFile(sourcePath) {
    const raw = fs.readFileSync(sourcePath, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n');
    if (!raw.trim()) throw new Error(`Subtitle file is empty: ${path.basename(sourcePath)}`);

    const lines = raw.split('\n');
    const cues = [];
    let index = 0;

    while (index < lines.length) {
        const line = lines[index].trim();
        if (!line || /^WEBVTT(?:\s|$)/i.test(line) || /^NOTE(?:\s|$)/i.test(line) || /^STYLE$/i.test(line) || /^REGION$/i.test(line)) {
            index++;
            continue;
        }

        if (!line.includes('-->')) {
            // SRT cue numbers and optional WebVTT cue identifiers.
            index++;
            continue;
        }

        const halves = line.split(/\s+-->\s+/);
        if (halves.length !== 2) {
            index++;
            continue;
        }
        const startToken = halves[0].trim();
        const endToken = halves[1].trim().split(/\s+/)[0];
        let start;
        let end;
        try {
            start = toVttTimestamp(startToken);
            end = toVttTimestamp(endToken);
        } catch (error) {
            throw new Error(`Invalid cue timing in ${path.basename(sourcePath)}: ${error.message}`);
        }

        const textLines = [];
        index++;
        while (index < lines.length && lines[index].trim() && !lines[index].includes('-->')) {
            textLines.push(lines[index]);
            index++;
        }
        const cueText = textLines.join('\n').trim();
        if (!cueText) throw new Error(`Subtitle cue has no text in ${path.basename(sourcePath)}.`);

        const startMs = timestampToMs(start);
        const endMs = timestampToMs(end);
        if (endMs <= startMs) throw new Error(`Subtitle cue end time must be after start time in ${path.basename(sourcePath)}.`);
        cues.push({ start, end, text: cueText });
    }

    if (!cues.length) {
        throw new Error(`No valid subtitle cues found in ${path.basename(sourcePath)}. Empty/invalid VTT files will not be uploaded.`);
    }
    return cues;
}

function timestampToMs(value) {
    const [h, m, tail] = value.split(':');
    const [s, ms] = tail.split('.');
    return (((Number(h) * 60 + Number(m)) * 60) + Number(s)) * 1000 + Number(ms);
}

function convertSubtitleToVtt(sourcePath) {
    if (!sourcePath) return null;
    if (!fs.existsSync(sourcePath)) throw new Error(`Subtitle file is missing: ${sourcePath}`);
    const cues = parseSubtitleFile(sourcePath);
    const vttPath = path.join(TEMP_DIR, `normalized_${randomUUID()}.vtt`);
    const body = cues.map((cue) => `${cue.start} --> ${cue.end}\n${cue.text}`).join('\n\n');
    const output = `WEBVTT\n\n${body}\n`;
    fs.writeFileSync(vttPath, output, 'utf8');

    // Validate the exact output that is about to be sent to R2.
    const check = fs.readFileSync(vttPath, 'utf8');
    if (!check.startsWith('WEBVTT\n') || !/-->/.test(check) || !check.replace(/^WEBVTT\s*/, '').trim()) {
        fs.rmSync(vttPath, { force: true });
        throw new Error(`Generated WebVTT validation failed for ${path.basename(sourcePath)}.`);
    }
    return vttPath;
}

async function uploadR2(filePath, key, contentType, onProgress = () => {}) {
    if (!filePath || !fs.existsSync(filePath)) throw new Error(`R2 upload file not found: ${filePath || '(empty path)'}`);
    const size = fs.statSync(filePath).size;
    if (!size) throw new Error(`Refusing to upload an empty file to R2: ${path.basename(filePath)}`);

    const client = getS3Client();
    let loaded = 0;
    let lastLoaded = 0;
    let lastAt = Date.now();
    const meter = new Transform({
        transform(chunk, encoding, callback) {
            loaded += chunk.length;
            const now = Date.now();
            let speed = null;
            if (now - lastAt >= 1000) {
                speed = (loaded - lastLoaded) / ((now - lastAt) / 1000);
                lastAt = now;
                lastLoaded = loaded;
            }
            onProgress(loaded, size, speed);
            callback(null, chunk);
        }
    });
    const source = fs.createReadStream(filePath);
    source.on('error', (error) => meter.destroy(error));
    try {
        await client.send(new PutObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: key,
            Body: source.pipe(meter),
            ContentLength: size,
            ContentType: contentType,
            CacheControl: contentType.startsWith('text/vtt') ? 'public, max-age=86400' : 'public, max-age=31536000, immutable'
        }));
        onProgress(size, size, 0);
    } finally {
        source.destroy();
        meter.destroy();
    }
}

async function deleteR2Keys(keys) {
    if (!keys.length || !process.env.R2_BUCKET_NAME) return;
    try {
        const client = getS3Client();
        for (const key of keys) {
            await client.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key }));
            console.warn(`[R2 rollback] Deleted incomplete object: ${key}`);
        }
    } catch (error) {
        console.error('[R2 rollback] Could not remove one or more incomplete objects:', error.message);
    }
}

function runSubtitleAI(inputPath, englishPath, sinhalaPath, updateStatus) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(AI_SCRIPT)) return reject(new Error('subtitle_ai.py is missing from the project.'));
        if (!fs.existsSync(PYTHON)) return reject(new Error(`Python virtual environment is missing: ${PYTHON}. Follow README setup.`));

        const child = spawn(PYTHON, [
            AI_SCRIPT,
            'process',
            '--input', inputPath,
            '--english-output', englishPath,
            '--sinhala-output', sinhalaPath
        ], {
            cwd: ROOT,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        let stdoutBuffer = '';
        let stderrBuffer = '';
        let settled = false;
        child.stdout.on('data', (chunk) => {
            stdoutBuffer += chunk.toString();
            const lines = stdoutBuffer.split('\n');
            stdoutBuffer = lines.pop() || '';
            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    const event = JSON.parse(line);
                    if (event.event === 'progress') {
                        updateStatus(event.stage || 'Generating subtitles', event.progress ?? null, {
                            detail: event.detail || ''
                        });
                    }
                    if (event.event === 'complete') {
                        updateStatus('English and Sinhala subtitles generated', 63, {
                            detail: `${event.english_cues} English / ${event.sinhala_cues} Sinhala cues`
                        });
                    }
                } catch {
                    console.log('[Subtitle AI]', line.slice(0, 500));
                }
            }
        });
        child.stderr.on('data', (chunk) => {
            stderrBuffer += chunk.toString();
            if (stderrBuffer.length > 12000) stderrBuffer = stderrBuffer.slice(-12000);
        });
        child.once('error', (error) => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        });
        child.once('close', (code, signal) => {
            if (settled) return;
            settled = true;
            if (code === 0 && fs.existsSync(englishPath) && fs.existsSync(sinhalaPath)) {
                const engSize = fs.statSync(englishPath).size;
                const sinSize = fs.statSync(sinhalaPath).size;
                if (engSize > 0 && sinSize > 0) return resolve();
            }
            reject(new Error(`Subtitle AI failed (exit=${code}, signal=${signal || 'none'}): ${stderrBuffer.slice(-3000) || 'No diagnostic output.'}`));
        });
    });
}

function getOriginalFileName(url) {
    try {
        return path.basename(decodeURIComponent(new URL(url).pathname)).toLowerCase();
    } catch {
        return '';
    }
}

async function telegramUpload(videoPath, thumbnailPath, title, permanentId, duration, fileSize, updateStatus) {
    const token = process.env.TG_BOT_TOKEN;
    const chatId = process.env.TG_CHAT_ID;
    if (!token || !chatId) {
        updateStatus('Telegram not configured — skipped', 96);
        return null;
    }
    const maxSize = Number(process.env.TG_MAX_UPLOAD_BYTES || (1.95 * 1024 ** 3));
    if (fileSize > maxSize) {
        updateStatus('Telegram skipped (file exceeds configured size limit)', 96);
        return null;
    }

    updateStatus('Preparing Telegram upload', 89);
    try {
        try {
            execFileSync('ffmpeg', [
                '-y', '-ss', '00:00:05', '-i', videoPath,
                '-vframes', '1', '-vf', 'scale=320:-2', '-q:v', '5', thumbnailPath
            ], { stdio: 'ignore', timeout: 120000 });
        } catch {
            // A thumbnail is optional; Telegram upload can proceed without one.
        }

        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('video', fs.createReadStream(videoPath), {
            filename: `${permanentId}.mp4`,
            contentType: 'video/mp4'
        });
        form.append('caption', `🎬 ${title}\nID: ${permanentId}`.slice(0, 1024));
        form.append('supports_streaming', 'true');
        if (duration > 0) form.append('duration', String(Math.round(duration)));
        if (fs.existsSync(thumbnailPath)) form.append('thumbnail', fs.createReadStream(thumbnailPath));

        const baseUrl = (process.env.TG_API_BASE_URL || 'http://127.0.0.1:8081').replace(/\/$/, '');
        const response = await axios.post(`${baseUrl}/bot${token}/sendVideo`, form, {
            headers: form.getHeaders(),
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
            timeout: 0,
            onUploadProgress: (event) => {
                updateStatus('Uploading to Telegram', event.total ? 89 + 7 * event.loaded / event.total : null, {
                    loadedBytes: event.loaded,
                    totalBytes: event.total || null
                });
            }
        });
        const fileId = response.data?.result?.video?.file_id || null;
        updateStatus('Telegram upload complete', 96, { detail: fileId ? 'Telegram file ID received' : 'Telegram accepted upload' });
        return fileId;
    } catch (error) {
        const description = error.response?.data?.description || error.message;
        console.error('Telegram upload failed (non-fatal):', description);
        updateStatus('Telegram upload failed — continuing', 96, { detail: description });
        return null;
    }
}

async function processVideo(jobData) {
    const {
        title,
        url,
        subtitle1,
        subtitle2
    } = jobData;
    const autoSubtitles = jobData.autoSubtitles !== false;
    const updateStatus = typeof jobData.updateStatus === 'function' ? jobData.updateStatus : () => {};

    // Fail fast before downloading/converting a large video if deployment settings are incomplete.
    const requiredConfig = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME', 'CF_VPS_API_KEY'];
    const missingConfig = requiredConfig.filter((name) => !process.env[name]);
    if (missingConfig.length) {
        throw new Error(`Required configuration missing in .env: ${missingConfig.join(', ')}`);
    }
    if (autoSubtitles && (!subtitle1 || !subtitle2)) {
        const whisperDir = path.resolve(ROOT, process.env.WHISPER_MODEL_DIR || 'models/faster-whisper-medium-en');
        const translationDir = path.resolve(ROOT, process.env.TRANSLATION_MODEL_DIR || 'models/hplt-en-si-ct2-int8');
        const modelFiles = [
            path.join(whisperDir, 'model.bin'), path.join(whisperDir, 'config.json'),
            path.join(translationDir, 'model.bin'), path.join(translationDir, 'config.json')
        ];
        const missingModels = modelFiles.filter((file) => !fs.existsSync(file));
        if (!fs.existsSync(PYTHON)) {
            throw new Error(`Python virtual environment is missing: ${PYTHON}. Follow README setup.`);
        }
        if (missingModels.length) {
            throw new Error('AI models are not installed. Run: source .venv/bin/activate && python subtitle_ai.py download-models');
        }
    }

    const id = randomUUID();
    const rawPath = path.join(TEMP_DIR, `raw_${id}.bin`);
    const outPath = path.join(TEMP_DIR, `out_${id}_264x.mp4`);
    const thumbPath = path.join(TEMP_DIR, `thumb_${id}.jpg`);
    const generatedEnglishPath = path.join(TEMP_DIR, `ai_${id}_eng.srt`);
    const generatedSinhalaPath = path.join(TEMP_DIR, `ai_${id}_sin.srt`);

    let englishSource = subtitle2 || null;
    let sinhalaSource = subtitle1 || null;
    let englishVtt = null;
    let sinhalaVtt = null;
    let completed = false;
    let permanentId = null;
    let telegramFileId = null;
    const uploadedR2Keys = [];

    try {
        console.log(`\n[Job Started] ${title}`);

        // 1) Download source video.
        updateStatus('Downloading video', 0, { detail: 'Connecting to source…', speed: null });
        const response = await axios({
            url,
            method: 'GET',
            responseType: 'stream',
            headers: { 'User-Agent': 'Mozilla/5.0 TIPIZ-VPS-Admin' },
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: 0,
            maxRedirects: 10,
            validateStatus: (status) => status >= 200 && status < 300
        });
        const expectedBytes = Number(response.headers['content-length']) || null;
        let lastAt = Date.now();
        let lastBytes = 0;
        let downloaded = 0;
        const meter = new Transform({
            transform(chunk, encoding, callback) {
                downloaded += chunk.length;
                const now = Date.now();
                let speed = null;
                if (now - lastAt >= 1000) {
                    speed = (downloaded - lastBytes) / ((now - lastAt) / 1000);
                    lastAt = now;
                    lastBytes = downloaded;
                }
                updateStatus('Downloading video', expectedBytes ? 24 * downloaded / expectedBytes : null, {
                    loadedBytes: downloaded,
                    totalBytes: expectedBytes,
                    speed
                });
                callback(null, chunk);
            }
        });
        await pipeline(response.data, meter, fs.createWriteStream(rawPath));
        if (!fs.existsSync(rawPath) || fs.statSync(rawPath).size === 0) throw new Error('Downloaded source video is empty.');

        updateStatus('Download complete — checking video', 25, {
            loadedBytes: fs.statSync(rawPath).size,
            totalBytes: fs.statSync(rawPath).size,
            speed: 0
        });
        const info = getVideoInfo(rawPath);
        const videoStream = (info.streams || []).find((stream) => stream.codec_type === 'video');
        if (!videoStream) throw new Error('No video stream found in the downloaded file.');
        const duration = Number(info.format?.duration) || 0;

        // 2) Keep an input whose URL filename already ends in 264x.mp4 exactly as supplied.
        const originalName = getOriginalFileName(url);
        const already264x = originalName.endsWith('264x.mp4');
        if (already264x) {
            updateStatus('Input already ends with 264x.mp4 — preserving original file', 62, {
                detail: 'No re-encoding performed, as configured'
            });
            await pipeline(fs.createReadStream(rawPath), fs.createWriteStream(outPath));
        } else {
            const preset = process.env.FFMPEG_PRESET || 'fast';
            const crf = process.env.FFMPEG_CRF || '23';
            const threads = String(Math.max(1, Number(process.env.FFMPEG_THREADS || 2)));
            const ffmpegArgs = [
                '-y', '-i', rawPath,
                '-map', '0:v:0', '-map', '0:a:0?',
                '-c:v', 'libx264', '-preset', preset, '-crf', crf,
                '-threads', threads, '-pix_fmt', 'yuv420p',
                '-c:a', 'aac', '-b:a', process.env.AAC_BITRATE || '160k', '-ac', '2',
                '-movflags', '+faststart',
                '-max_muxing_queue_size', '2048',
                '-progress', 'pipe:1', '-nostats',
                outPath
            ];
            await runFFmpeg(ffmpegArgs, duration, updateStatus, 'Converting video to H.264 264x.mp4');
        }
        if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) throw new Error('Output 264x.mp4 was not created or is empty.');
        const outputInfo = getVideoInfo(outPath);
        if (!(outputInfo.streams || []).some((stream) => stream.codec_type === 'video')) {
            throw new Error('Output 264x.mp4 does not contain a video stream.');
        }
        const fileSize = fs.statSync(outPath).size;

        // 3) AI subtitle generation (English audio only -> English SRT + Sinhala SRT).
        // Manually uploaded language files take precedence; AI fills whichever is missing.
        if (autoSubtitles && (!englishSource || !sinhalaSource)) {
            updateStatus('Starting AI subtitle generation', 63, {
                detail: 'Whisper medium.en → English subtitles → HPLT English-to-Sinhala translation'
            });
            await runSubtitleAI(outPath, generatedEnglishPath, generatedSinhalaPath, updateStatus);
            if (!englishSource) englishSource = generatedEnglishPath;
            if (!sinhalaSource) sinhalaSource = generatedSinhalaPath;
        }

        // 4) Normalize and strictly validate both files before uploading any R2 object.
        sinhalaVtt = convertSubtitleToVtt(sinhalaSource);
        englishVtt = convertSubtitleToVtt(englishSource);

        permanentId = randomUUID();
        const videoKey = `videos/${permanentId}.mp4`;
        const sinhalaKey = sinhalaVtt ? `subtitles/${permanentId}_sin.vtt` : null;
        const englishKey = englishVtt ? `subtitles/${permanentId}_eng.vtt` : null;

        // 5) R2 video upload.
        updateStatus('Uploading video to Cloudflare R2', 66, { detail: 'Uploading MP4' });
        await uploadR2(outPath, videoKey, 'video/mp4', (loaded, total, speed) => {
            updateStatus('Uploading video to Cloudflare R2', total ? 66 + 16 * loaded / total : null, {
                loadedBytes: loaded, totalBytes: total, speed
            });
        });
        uploadedR2Keys.push(videoKey);

        // 6) R2 subtitle uploads. These are validated non-empty WebVTT files.
        const subtitleTasks = [
            { file: sinhalaVtt, key: sinhalaKey, label: 'Sinhala subtitle' },
            { file: englishVtt, key: englishKey, label: 'English subtitle' }
        ].filter((task) => task.file && task.key);

        for (let i = 0; i < subtitleTasks.length; i++) {
            const task = subtitleTasks[i];
            const base = 82 + (i / Math.max(1, subtitleTasks.length)) * 5;
            updateStatus(`Uploading ${task.label} to R2`, base, { detail: path.basename(task.file) });
            await uploadR2(task.file, task.key, 'text/vtt; charset=utf-8', (loaded, total, speed) => {
                updateStatus(`Uploading ${task.label} to R2`, total ? base + 5 * (loaded / total) / Math.max(1, subtitleTasks.length) : null, {
                    loadedBytes: loaded, totalBytes: total, speed
                });
            });
            uploadedR2Keys.push(task.key);
        }

        // 7) Telegram upload is preserved and intentionally non-fatal.
        telegramFileId = await telegramUpload(
            outPath, thumbPath, title, permanentId, duration, fileSize, updateStatus
        );

        // 8) Preserve existing Cloudflare Worker database-sync integration.
        updateStatus('Syncing video record to database', 98, { detail: 'Sending video and subtitle R2 keys' });
        const cfUrl = (process.env.CF_API_URL || 'https://tipiz.moviezonee.workers.dev').replace(/\/$/, '');
        const syncUrl = `${cfUrl}/api/vps/sync`;
        const syncPayload = {
            uuid: permanentId,
            title,
            r2_key: videoKey,
            telegram_file_id: telegramFileId,
            source_type: 'r2',
            // Subtitle keys are sent in explicit language-specific fields and a grouped object.
            subtitle_si_key: sinhalaKey,
            subtitle_en_key: englishKey,
            subtitle_si: sinhalaKey,
            subtitle_en: englishKey,
            subtitles: { si: sinhalaKey, en: englishKey }
        };
        const syncResponse = await axios.post(syncUrl, syncPayload, {
            headers: {
                Authorization: `Bearer ${process.env.CF_VPS_API_KEY || ''}`,
                'Content-Type': 'application/json'
            },
            timeout: 60000,
            maxBodyLength: 2 * 1024 * 1024
        });
        if (syncResponse.status < 200 || syncResponse.status >= 300) {
            throw new Error(`Cloudflare database sync failed with HTTP ${syncResponse.status}`);
        }

        completed = true;
        console.log(`[Job Completed] ${title} (${permanentId})`);
        updateStatus('Completed — video and subtitles uploaded', 100, {
            detail: `R2 video: ${videoKey}; Sinhala VTT: ${sinhalaKey || 'none'}; English VTT: ${englishKey || 'none'}`
        });
        return { permanentId, videoKey, sinhalaKey, englishKey, telegramFileId };
    } catch (error) {
        console.error(`[Job Failed] ${title}:`, error.stack || error.message);
        // Remove R2 objects from an incomplete run so retries do not leave orphan videos/VTTs.
        await deleteR2Keys(uploadedR2Keys);
        throw error;
    } finally {
        // Generated/normalized files and video work files are always temporary.
        const cleanup = [
            rawPath, outPath, thumbPath,
            generatedEnglishPath, generatedSinhalaPath,
            englishVtt, sinhalaVtt
        ];
        // Keep manually uploaded SRT/VTT files after a failed job so Retry can reuse them.
        if (completed) cleanup.push(subtitle1, subtitle2);
        for (const file of new Set(cleanup.filter(Boolean))) {
            try {
                if (fs.existsSync(file)) fs.rmSync(file, { force: true });
            } catch (error) {
                console.error(`Cleanup failed for ${file}: ${error.message}`);
            }
        }
    }
}

module.exports = {
    processVideo,
    convertSubtitleToVtt,
    parseSubtitleFile
};
