# TIPIZ VPS Admin — AI subtitle edition

This project downloads a direct video URL, converts non-`264x.mp4` inputs to H.264/AAC MP4, optionally generates English and Sinhala subtitles, uploads the video and validated WebVTT subtitle files to Cloudflare R2, sends the video to Telegram (when configured), and syncs the record to the existing Cloudflare Worker API.

## What this version does

- **English audio input:** uses `Systran/faster-whisper-medium.en`, with `language="en"` and `task="transcribe"`. It creates English subtitles with word-level timestamps. It does not try to translate other spoken source languages.
- **Sinhala translation:** translates the English cue text to Sinhala with `HPLT/translate-en-si-v2.0-hplt_opus`, using CTranslate2 INT8 on CPU. Each translated cue keeps the original cue timing.
- **Auto subtitles:** enabled by default in the panel. A manually uploaded Sinhala or English file takes priority for that language; AI generates whichever language is missing. Turn the checkbox off to use manual subtitles only.
- **VTT validation:** SRT and VTT files are parsed and normalized into valid `WEBVTT` output before upload. Empty files, files with no cues, invalid timestamps, or empty cue text are rejected instead of silently uploading blank `.vtt` objects.
- **R2:** video keys remain under `videos/`; subtitles remain under `subtitles/` with `_sin.vtt` and `_eng.vtt` suffixes. The sync request now also sends the Sinhala and English subtitle keys.
- **Telegram:** the existing Bot API `sendVideo` upload is preserved. Telegram upload errors are non-fatal so they do not cancel a successful R2/database job.
- **Queue and retries:** `data/queue.json` is saved atomically. Failed jobs retain manually uploaded subtitle files for retry; generated and normalized temporary files are cleaned up.
- **Video conversion:** an input URL whose filename ends with `264x.mp4` is copied unchanged. Every other input is encoded to H.264/AAC MP4 with CRF 23 by default.

> **Important integration note:** this archive contains the VPS Admin project, not the separate Cloudflare Worker or the public TIPIZ player. The VPS sync request sends `subtitle_si_key`, `subtitle_en_key`, `subtitle_si`, `subtitle_en`, and `subtitles: {si, en}`. The Cloudflare Worker must preserve one of these forms in the video record, and the player must read those stored keys. The VPS can upload the VTT objects to R2, but the separate Worker/player source is required to verify the exact database column names and player-side subtitle selection.

---

# A. Recommended VPS size and disk

For the English `medium.en` model and the HPLT Sinhala translator, use at least:

- Ubuntu 24.04 LTS x86-64
- 2 vCPU (4 vCPU is better for video conversion)
- 8 GB RAM recommended
- **12–16 GB root disk recommended**

The `medium.en` checkpoint is about 1.53 GB on Hugging Face. The HPLT source checkpoint is about 311 MB before CTranslate2 conversion. The runtime also needs the Python environment, Node modules, OS packages, model cache metadata, and free space for temporary video files. A 6.8 GB root disk with about 2.4 GB free is too tight for a reliable setup and video jobs. Expand the AWS EBS root volume before downloading models.

## Expand an AWS EBS root volume

1. In AWS EC2 → Volumes, select the root EBS volume attached to the VPS and choose **Modify volume**.
2. Increase it to at least 12 GB (16 GB gives more breathing room), then wait until the volume modification is completed/optimizing.
3. On the VPS, identify the actual block device and partition; do not guess the device name:

```bash
lsblk -o NAME,SIZE,FSTYPE,MOUNTPOINTS
findmnt -no SOURCE,FSTYPE /
df -h /
```

4. For a common Nitro/NVMe layout such as `/dev/nvme0n1` with root partition `/dev/nvme0n1p1`, run (replace device/partition with the ones shown by `lsblk`):

```bash
sudo growpart /dev/nvme0n1 1
sudo resize2fs /dev/nvme0n1p1
```

For an older Xen layout such as `/dev/xvda1`, use the matching parent device and partition number, for example `sudo growpart /dev/xvda 1` then `sudo resize2fs /dev/xvda1`. Do not run either example until `lsblk` confirms the correct device. If the filesystem is XFS, use `xfs_growfs /` instead of `resize2fs`.

Verify the result:

```bash
df -h /
```

---

# B. Fresh Ubuntu VPS installation

Run commands as the normal `ubuntu` user. Use `sudo` only where shown. Do not run PM2 as root.

## 1. Update Ubuntu and install system dependencies

```bash
sudo apt update
sudo apt upgrade -y
sudo apt install -y git curl ca-certificates build-essential ffmpeg python3 python3-venv python3-pip
```

Check the versions:

```bash
node --version || true
python3 --version
ffmpeg -version | head -1
ffprobe -version | head -1
```

## 2. Install Node.js 22 and PM2

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2

node --version
npm --version
pm2 --version
```

## 3. Clone the GitHub repository

```bash
git clone https://github.com/Oska2007/tipiz-vps-admin.git
cd ~/tipiz-vps-admin
```

If Git asks for credentials, authenticate using your GitHub method. Do not put GitHub tokens into this README or `.env`.

## 4. Install Node.js dependencies

```bash
cd ~/tipiz-vps-admin
npm ci
```

## 5. Create the Python virtual environment and install AI dependencies

```bash
cd ~/tipiz-vps-admin
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install --no-cache-dir -r requirements.txt
deactivate
```

No CUDA/GPU packages are required. This setup uses CPU INT8 inference.

## 6. Create `.env`

```bash
cd ~/tipiz-vps-admin
cp .env.example .env
openssl rand -hex 32
nano .env
```

Paste the generated random value into `SESSION_SECRET`, and replace all placeholders with your actual values.

Required values:

- `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `SESSION_SECRET`
- `CF_API_URL`, `CF_VPS_API_KEY`
- `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`

Telegram values are optional. The panel and R2 video/subtitle uploads can run without Telegram, but Telegram upload is skipped unless `TG_BOT_TOKEN` and `TG_CHAT_ID` are set.

For HTTPS through Cloudflare, set `COOKIE_SECURE=true`. For direct HTTP testing by IP address, set `COOKIE_SECURE=false`. Keep the admin port restricted in the AWS Security Group; do not expose the Telegram local API port publicly.

## 7. Download and validate AI models

This step downloads the English `medium.en` checkpoint and the HPLT EN→SI translator, then converts HPLT to CTranslate2 INT8.

```bash
cd ~/tipiz-vps-admin
source .venv/bin/activate
python subtitle_ai.py download-models
python subtitle_ai.py check
deactivate
```

The model download can use a significant amount of disk space and time. Do not start a production queue job until this step finishes successfully.

## 8. Create runtime folders and check permissions

```bash
cd ~/tipiz-vps-admin
mkdir -p data temp models
[ -f data/queue.json ] || printf '[]\n' > data/queue.json
chmod 700 .env
chmod 700 data temp
```

Do not put `.env`, model weights, `temp/`, or `data/queue.json` into GitHub.

## 9. Optional: enable Telegram uploads above the standard Bot API upload limit

The project defaults to `http://127.0.0.1:8081`, which is intended for a local Bot API server. Telegram's local mode supports uploads up to 2000 MB; it requires your own `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` and the server must run with `--local`. The upstream project documents these requirements in its README: https://github.com/tdlib/telegram-bot-api#usage.

For a convenient Docker deployment, one community-maintained image built from the upstream Telegram Bot API source is `ghcr.io/jasonsecurity/telegram-bot-api`. Review that image's source and choose/pin a release you trust before production use. Create a dedicated environment file (do not pass your full TIPIZ `.env` into the container):

```bash
sudo apt install -y docker.io
sudo systemctl enable --now docker
mkdir -p "$HOME/telegram-bot-api-data"
mkdir -p "$HOME/telegram-bot-api"
nano "$HOME/telegram-bot-api/.env"
```

Put only these two values in that file, then save it:

```env
TELEGRAM_API_ID=your_api_id
TELEGRAM_API_HASH=your_api_hash
```

Protect the file and start the local server:

```bash
chmod 600 "$HOME/telegram-bot-api/.env"
sudo docker run -d \
  --name telegram-bot-api \
  --restart unless-stopped \
  -p 127.0.0.1:8081:8081 \
  --env-file "$HOME/telegram-bot-api/.env" \
  -v "$HOME/telegram-bot-api-data:/var/lib/telegram-bot-api" \
  ghcr.io/jasonsecurity/telegram-bot-api:latest
```

Check it:

```bash
sudo docker ps
sudo docker logs --tail 80 telegram-bot-api
curl -sS http://127.0.0.1:8081/ || true
```

The published port is bound to loopback only. Do not open port 8081 in the AWS Security Group or UFW. The upstream Telegram docs also say that before moving a bot from Telegram's hosted Bot API to a local server, call `logOut` on the hosted API first. If you do not use a local Bot API server, set `TG_API_BASE_URL=https://api.telegram.org`; the hosted API has a much lower upload limit than local mode, so large video uploads may be skipped/fail. Telegram upload errors remain non-fatal to the R2 job.

## 10. Start TIPIZ Admin with PM2

```bash
cd ~/tipiz-vps-admin
node --check server.js
node --check worker.js
source .venv/bin/activate
python -m py_compile subtitle_ai.py
deactivate

pm2 start server.js --name tipiz-admin
pm2 save
pm2 startup
```

PM2 prints one `sudo ...` startup command. Copy and run the exact command it prints, then run:

```bash
pm2 save
pm2 status
pm2 logs tipiz-admin --lines 80
```

## 11. Open panel access

Allow port 3000 only from your trusted IP address in the AWS EC2 Security Group. If using UFW:

```bash
sudo ufw allow from YOUR_PUBLIC_IP to any port 3000 proto tcp
sudo ufw status
```

Replace `YOUR_PUBLIC_IP` with your real public IP. Do not use `0.0.0.0/0` unless you deliberately accept exposing the login page to the entire internet. Cloudflare reverse proxying alone does not automatically open the EC2 Security Group.

Open:

```text
http://YOUR_VPS_PUBLIC_IP:3000
```

or your HTTPS Cloudflare-proxied admin hostname if you have configured the proxy/tunnel and TLS correctly.

---

# C. Updating an existing VPS without losing settings or queue

Do this only when no video is currently processing. First check:

```bash
pm2 status
pgrep -af 'ffmpeg|subtitle_ai.py' || true
```

When the queue is idle, make backups and update the source. This does not overwrite `.env`, `data/queue.json`, or model files:

```bash
cd ~/tipiz-vps-admin
mkdir -p ~/tipiz-backups
cp -a .env ~/tipiz-backups/.env.$(date +%Y%m%d-%H%M%S)
cp -a data/queue.json ~/tipiz-backups/queue.$(date +%Y%m%d-%H%M%S).json 2>/dev/null || true
pm2 stop tipiz-admin

git status --short
git pull --ff-only
npm ci
source .venv/bin/activate
python -m pip install --no-cache-dir -r requirements.txt
python -m py_compile subtitle_ai.py
deactivate
node --check server.js
node --check worker.js
pm2 restart tipiz-admin --update-env
pm2 save
```

If you replaced the code manually rather than pulling from GitHub, keep the same `.env`, `data/queue.json`, `.venv`, and model folders. Do not run `git clean -fdx` or `rm -rf temp/*` on a live queue.

---

# D. How subtitles work

1. The downloaded video is checked with `ffprobe`.
2. If the source URL filename ends with `264x.mp4`, the downloaded file is copied without re-encoding. Every other source is encoded as H.264 (`libx264`, CRF 23 by default), AAC audio, and MP4 fast-start.
3. If AI subtitles are enabled and either language was not manually uploaded, the worker invokes `subtitle_ai.py`.
4. Whisper `medium.en` transcribes English audio and builds word-timed English SRT cues. The code explicitly uses `language="en"` and `task="transcribe"`.
5. HPLT EN→SI translates the English cue text to Sinhala. Cue start/end times are carried across unchanged.
6. Both subtitle files are normalized and validated as WebVTT. A missing cue, blank cue text, invalid timestamp, or empty file stops the job before the upload.
7. The MP4 and available VTT files are uploaded to R2. The video and subtitle keys are then sent to the Cloudflare Worker sync endpoint.
8. Telegram upload is attempted if configured. A Telegram error is recorded but does not prevent R2/database completion.
9. Successful jobs clean their video and subtitle temp files. Failed jobs clean generated media but keep manually uploaded subtitle files so Retry can reuse them.

### R2 subtitle object names

For a video ID such as `VIDEO_UUID`:

```text
videos/VIDEO_UUID.mp4
subtitles/VIDEO_UUID_sin.vtt
subtitles/VIDEO_UUID_eng.vtt
```

If you want the public player to load subtitles, the Cloudflare Worker must store these R2 object keys against the video record and the player must request the matching object. This VPS repository cannot alter a separate Worker or the player's code.

---

# E. Useful commands

```bash
# App status and logs
pm2 status
pm2 logs tipiz-admin --lines 100

# Restart after a code or .env update
pm2 restart tipiz-admin --update-env
pm2 save

# Python AI module / model readiness
cd ~/tipiz-vps-admin
source .venv/bin/activate
python subtitle_ai.py check
deactivate

# CPU and memory
sudo apt install -y sysstat htop
mpstat -P ALL 1
free -h
htop

# Disk and project sizes
df -h /
du -xhd1 ~/tipiz-vps-admin 2>/dev/null | sort -h
sudo du -xhd1 /var 2>/dev/null | sort -h

# Telegram Bot API
sudo docker ps
sudo docker logs --tail 100 telegram-bot-api

# Check whether active media processes are running
pgrep -af 'ffmpeg|subtitle_ai.py' || true
```

## Queue and temp-file safety

- `data/queue.json` is the persistent queue. Do not delete or overwrite it unless you intend to discard queued/history records.
- `temp/` contains active downloads, conversions, uploaded manual subtitles, and temporary VTT outputs. Do not clear it while jobs are queued or processing.
- A failed job may retain manually uploaded subtitle files for Retry. Delete that job from the panel if you no longer need the retry source files.
- The app automatically cleans temporary video files after a job completes or fails. It preserves the manual subtitle source only for failed jobs.

## Common failures

**`SESSION_SECRET is missing or too short`**  
Set `SESSION_SECRET` to a random value at least 32 characters long, then restart PM2.

**`Python virtual environment is missing`**  
Run the Python venv installation steps in section B.5.

**`Whisper download is incomplete`**  
Check free disk space and internet access, then re-run `python subtitle_ai.py download-models`. The download is resumable through Hugging Face's cache/local-dir logic.

**`No valid subtitle cues found` / `Subtitle file is empty`**  
The uploaded SRT/VTT has no usable cues or blank cue text. Replace it with a valid subtitle or turn on AI generation for that missing language.

**R2 credential or upload error**  
Check all four R2 variables, bucket permissions, account endpoint, and system clock. Do not remove R2 upload code to work around it.

**Telegram fails but job completes**  
Check `TG_BOT_TOKEN`, `TG_CHAT_ID`, `TG_API_BASE_URL`, and the local Bot API container. Telegram is deliberately non-fatal; R2 and database sync are independent.

**Subtitle files exist in R2 but the player does not show them**  
Check that the Cloudflare Worker `/api/vps/sync` route persists `subtitle_si_key` and `subtitle_en_key` (or the grouped `subtitles` object) and that the player reads those exact keys. The separate Worker/player source is needed to make that end-to-end mapping exact.
