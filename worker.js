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
    PutObjectCommand,
    DeleteObjectCommand
} = require('@aws-sdk/client-s3');

const {
    randomUUID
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

function escapeVttText(text) {

    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

}

function convertSrtToVtt(sourcePath) {
    if (!sourcePath) return null;
    const ext = path.extname(sourcePath).toLowerCase();
    if (!['.srt', '.vtt'].includes(ext)) return null;

    let text = fs.readFileSync(sourcePath, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n')
        .trim();
    if (!text) throw new Error(`Subtitle file is empty: ${path.basename(sourcePath)}`);

    // Parse cue blocks line-by-line; tolerate missing blank lines and SRT/VTT variants.
    const lines = text.split('\n');
    const cues = [];
    for (let i = 0; i < lines.length; i++) {
        const timeLine = lines[i].trim();
        if (!/\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->/.test(timeLine)) continue;
        const match = timeLine.match(/^(.+?)\s*-->\s*(.+)$/);
        if (!match) continue;
        const normalize = (stamp) => {
            const m = stamp.trim().match(/^(\d{1,2}:\d{2}:\d{2})[.,](\d{1,3})(.*)$/);
            if (!m) return stamp.trim();
            return `${m[1]}.${m[2].padEnd(3, '0')}${m[3] || ''}`;
        };
        const timing = `${normalize(match[1])} --> ${normalize(match[2])}`;
        const body = [];
        for (let j = i + 1; j < lines.length; j++) {
            if (/^\s*\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->/.test(lines[j].trim())) break;
            if (!lines[j].trim() && body.length) break;
            if (lines[j].trim() && !/^\s*\d+\s*$/.test(lines[j])) body.push(lines[j]);
        }
        if (body.join('').trim()) {
            cues.push(`${timing}\n${escapeVttText(body.join('\n').trim())}`);
        }
    }
    if (!cues.length) throw new Error(`No valid subtitle cues found in ${path.basename(sourcePath)}. Check that the file contains timestamp lines and subtitle text.`);
    const vttPath = ext === '.vtt' ? sourcePath : `${sourcePath}.vtt`;
    fs.writeFileSync(vttPath, `WEBVTT\n\n${cues.join('\n\n')}\n`, 'utf8');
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
        const abort = () => ffmpeg.kill('SIGTERM');
        if (signal) {
            if (signal.aborted) abort();
            else signal.addEventListener('abort', abort, { once: true });
        }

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

        ffmpeg.on('error', reject);

        ffmpeg.on('close', code => {
            if (signal) signal.removeEventListener('abort', abort);
            if (signal && signal.aborted) return reject(new Error('Job cancelled'));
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

            ContentType: contentType

        }),
        signal ? { abortSignal: signal } : undefined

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

    const checkCancelled = () => { if (signal && signal.aborted) throw new Error('Job cancelled'); };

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
    const uploadedR2Keys = [];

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

        checkCancelled();
        const response = await axios({

            url,

            method: 'GET',

            responseType: 'stream',

            headers: {
                'User-Agent': 'Mozilla/5.0'
            },

            maxContentLength: Infinity,

            maxBodyLength: Infinity,

            timeout: 0,
            signal,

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
            fs.createWriteStream(rawPath),
            signal ? { signal } : {}
        );
        checkCancelled();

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
                fs.createWriteStream(outPath),
                signal ? { signal } : {}
            );
            checkCancelled();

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
                    'fast',
                    '-crf',
                    '23',
                    '-threads',
                    '1'
                );

            }

            args.push(
                '-c:a',
                'aac',
                '-b:a',
                '160k',
                '-ac',
                '2',
                '-movflags',
                '+faststart',
                '-progress',
                'pipe:1',
                '-nostats',
                outPath
            );

            await runFFmpeg(
                args, duration, updateStatus,
                mode === 'AUDIO_ONLY' ? 'Converting audio to AAC' : 'Converting video to H.264 MP4',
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

        console.log(
            `Processing mode: ${mode}; output ${(fileSize / 1048576).toFixed(2)} MB`
        );

        permanentId = randomUUID();

        const r2Key = `videos/${permanentId}.mp4`;

        // ========================================
        checkCancelled();
        // 4. SUBTITLE CONVERSION
        // ========================================

        sub1Vtt = convertSrtToVtt(subtitle1);

        sub2Vtt = convertSrtToVtt(subtitle2);

        // ========================================
        checkCancelled();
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

        uploadedR2Keys.push(r2Key);
        updateStatus(
            'R2 video upload complete',
            84
        );

        // ========================================
        checkCancelled();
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
            uploadedR2Keys.push(task.key);

        }

        // ========================================
        checkCancelled();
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

                        timeout: 0,
                        signal,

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

                console.error(
                    'Telegram upload failed:',
                    e.response?.data?.description || e.message
                );

                updateStatus(
                    'Telegram upload failed — continuing with database sync',
                    97,
                    {
                        detail:
                            e.response?.data?.description ||
                            e.message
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

                timeout: 60000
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

        if (!completed && uploadedR2Keys.length) {
            for (const key of uploadedR2Keys) {
                try {
                    await s3Client.send(new DeleteObjectCommand({
                        Bucket: process.env.R2_BUCKET_NAME,
                        Key: key
                    }));
                } catch (e) {
                    console.error(`Could not remove partial R2 object ${key}:`, e.message);
                }
            }
        }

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
    convertSrtToVtt
};