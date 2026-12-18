# TIPIZ VPS Admin Panel – V4 Subtitle Formatting Preservation

This project provides a web admin panel for:

- processing direct video links with FFmpeg
- converting video to H.264/AAC MP4 when required
- embedding Sinhala and English subtitle files
- uploading videos and subtitles to Cloudflare R2
- optionally uploading videos to Telegram
- synchronizing video metadata with the Cloudflare API
- retaining and retrying queued jobs across server restarts

The following instructions describe a fresh Ubuntu 22.04 or 24.04 VPS deployment.

## 1. VPS requirements

- Ubuntu 22.04 or 24.04
- an Ubuntu user with `sudo` access
- a public IP address
- at least 2 GB RAM
- enough disk space for temporary video downloads and processing
- Node.js 20
- Docker
- FFmpeg
- Cloudflare R2 credentials
- a Cloudflare API key
- an admin username and password

Open port 3000 only when there is no reverse proxy:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 3000/tcp
sudo ufw enable
```

If an Nginx reverse proxy is used later, close port 3000 and expose only ports 80 and 443:

```bash
sudo ufw allow 'Nginx Full'
```

## 2. Update Ubuntu and install system packages

```bash
sudo apt update
sudo apt upgrade -y

sudo apt install -y curl git ffmpeg docker.io ufw

sudo systemctl enable docker
sudo systemctl start docker
sudo systemctl enable docker --now
```

## 3. Install Node.js 20

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

node --version
npm --version
ffmpeg -version
ffprobe -version
docker --version
```

Install PM2 globally:

```bash
sudo npm install -g pm2
pm2 --version
```

## 4. Download the project

```bash
cd ~
git clone https://github.com/Oska2007/tipiz-vps-admin.git
cd tipiz-vps-admin
npm install
```

If the repository is already present:

```bash
cd ~/tipiz-vps-admin
git pull
npm install
```

## 5. Create the environment file

Create `.env`:

```bash
nano .env
```

Add the required configuration:

```ini
# Admin panel
PORT=3000
ADMIN_USERNAME=admin
ADMIN_PASSWORD=use_a_long_random_password
SESSION_SECRET=use_a_long_random_secret

# Optional: set true only when the app is behind HTTPS and
# Express is correctly configured to receive the secure proxy setting.
COOKIE_SECURE=false

# Cloudflare Worker API
CF_API_URL=https://tipiz.moviezonee.workers.dev
CF_VPS_API_KEY=your_cloudflare_vps_api_key

# Cloudflare R2
R2_ACCESS_KEY_ID=your_r2_access_key
R2_SECRET_ACCESS_KEY=your_r2_secret_key
R2_ENDPOINT=https://xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.r2.cloudflaredns.com
R2_BUCKET_NAME=your_bucket_name

# Optional Telegram upload
TG_BOT_TOKEN=123456789:your_bot_token
TG_CHAT_ID=-1001234567890

# Telegram Local Bot API Server
TELEGRAM_API_ID=123456
TELEGRAM_API_HASH=your_telegram_api_hash
TG_API_BASE_URL=http://127.0.0.1:8081
TELEGRAM_LOCAL=1
```

Environment variable notes:

- `SESSION_SECRET` must be a random, long secret.
- `ADMIN_PASSWORD` should not be an example password.
- `R2_ENDPOINT` must be the account R2 S3 endpoint, not a public bucket URL.
- `TG_BOT_TOKEN` and `TG_CHAT_ID` are optional. If they are absent, Telegram uploads are skipped.
- `TG_API_BASE_URL` can point to a local Telegram Bot API server or a public Telegram Bot API server.
- `COOKIE_SECURE=true` should be used only when the panel is served through HTTPS.
- Never commit `.env` to Git or share it.

## 6. Create persistent directories

The server creates these automatically when it starts:

```text
data/
temp/
```

Ensure the deployment user owns the project directory:

```bash
cd ~
sudo chown -R "$USER":"$USER" ~/tipiz-vps-admin
```

Do not delete `data/queue.json` while jobs are active.

## 7. Start the optional Telegram Local Bot API Server

Telegram's standard Bot API has file upload limits. A local Bot API server is recommended for larger files.

Start the container:

```bash
cd ~/tipiz-vps-admin

sudo docker run -d \
  --restart unless-stopped \
  --name telegram-bot-api \
  -p 127.0.0.1:8081:8081 \
  --env-file .env \
  -e TELEGRAM_LOCAL=1 \
  aiogram/telegram-bot-api:latest
```

Check it:

```bash
sudo docker ps
sudo docker logs --tail 100 telegram-bot-api
```

The container listens only on `127.0.0.1:8081`, so it is not exposed directly to the internet.

To stop and remove it later:

```bash
sudo docker stop telegram-bot-api
sudo docker rm telegram-bot-api
```

To recreate it after environment changes:

```bash
sudo docker rm -f telegram-bot-api
sudo docker run -d \
  --restart unless-stopped \
  --name telegram-bot-api \
  -p 127.0.0.1:8081:8081 \
  --env-file .env \
  -e TELEGRAM_LOCAL=1 \
  aiogram/telegram-bot-api:latest
```

## 8. Start the admin panel

Start it directly for a first test:

```bash
cd ~/tipiz-vps-admin
node server.js
```

Open:

```text
http://SERVER_IP:3000/login.html
```

Stop the direct process with `Ctrl+C`, then start it with PM2:

```bash
pm2 start server.js --name tipiz-admin
pm2 save
pm2 startup
```

When `pm2 startup` prints a `sudo` command, run that exact command.

Check the process:

```bash
pm2 status
pm2 logs tipiz-admin --lines 100
```

Useful PM2 commands:

```bash
pm2 restart tipiz-admin
pm2 stop tipiz-admin
pm2 delete tipiz-admin
pm2 resurrect
```

After changing `.env`, restart the application:

```bash
pm2 restart tipiz-admin --update-env
```

## 9. Optional: add Nginx and HTTPS

This step is recommended for public deployments.

Install Nginx and Certbot:

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
```

Create a virtual host:

```bash
sudo nano /etc/nginx/sites-available/tipiz-admin
```

Replace `admin.example.com` with the real domain:

```nginx
server {
    listen 80;
    server_name admin.example.com;

    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Enable the site:

```bash
sudo ln -s /etc/nginx/sites-available/tipiz-admin /etc/nginx/sites-enabled/tipiz-admin
sudo nginx -t
sudo systemctl restart nginx
```

Point the domain's DNS A record to the VPS IP, then install HTTPS:

```bash
sudo certbot --nginx -d admin.example.com
```

Set `COOKIE_SECURE=true` in `.env` and restart:

```bash
pm2 restart tipiz-admin --update-env
```

Close direct public access to port 3000:

```bash
sudo ufw deny 3000/tcp
sudo ufw allow 'Nginx Full'
sudo ufw status
```

## 10. Verify the installation

```bash
curl -I http://127.0.0.1:3000/login.html
curl -i http://127.0.0.1:3000/api/status
```

The login page should return HTTP 200. The unauthenticated status API should return HTTP 401:

```json
{
  "ok": false,
  "error": "Session expired. Please log in again."
}
```

Then open the panel in a browser and log in with `ADMIN_USERNAME` and `ADMIN_PASSWORD`.

## 11. Normal operation

Submit 1 to 10 videos per batch. Each row requires:

- a video title
- an HTTP or HTTPS direct-video URL
- optional Sinhala subtitles
- optional English subtitles

Subtitle files must use `.srt` or `.vtt`.

During SRT/VTT conversion, the subtitle cleaner removes likely third-party
promotional and credit-card cues in both Sinhala and English. It detects direct
URLs/domains (including common spaced `dot` forms), website calls to action,
movie/subtitle-site promotions, and social-channel promotions such as Telegram,
WhatsApp, Facebook, Instagram, YouTube, and similar platforms. It also removes
subtitle-provider/release credits, translator/subtitler credit cards, and clear
translator or subtitle copyright notices. Matching is performed against visible
cue text after HTML and ASS/SSA styling instructions are excluded from the
classification check.

V4 also preserves common subtitle formatting when writing VTT:

- HTML `<font color="...">` colors become WebVTT `<c.class>` markup plus a
  generated `STYLE` / `::cue(.class)` rule.
- Common `face`, `size`, and inline CSS font properties are converted to
  supported WebVTT cue styles where possible.
- `<b>`, `<i>`, and `<u>` are retained as valid WebVTT cue markup.
- Common ASS/SSA primary-color, font-size, font-family, bold, italic,
  underline, strike-through, and alpha override tags are mapped to WebVTT
  class styles where possible.
- Existing valid VTT `STYLE` blocks, cue identifiers, cue settings, existing
  WebVTT classes, and inline timestamp tags are retained.

Only a matching promotional/credit cue is removed; the original timing line of
every retained VTT cue is preserved. SRT timestamps are converted to the
WebVTT dot-millisecond syntax without changing their represented times.
Ordinary dialogue that merely mentions a website or social platform is
intended to remain. The detector uses text patterns, so it cannot identify an
unknown site brand when no URL or promotional wording is present, and no
text-only detector can guarantee every advert without any risk of false
positives. Review unusual subtitle files when exact cue preservation is
critical.

VTT color/font rendering depends on the playback application's WebVTT `STYLE`
and `::cue` support. A requested font face must also be installed/available to
the playback environment; some third-party players may ignore embedded VTT
styles.


The queue processes one job at a time. Processing, queued, cancelling and active jobs survive a server restart according to the stored queue state:

- processing jobs return to the queue
- cancelling jobs become cancelled
- completed, failed and cancelled jobs remain in the last 100 history entries

Use **Clear History** to remove all completed, failed and cancelled jobs at once. Queued and processing jobs are kept.

Retry is available for failed jobs. The retry requires the original temporary subtitle files to still exist.

## 12. Updating the application

```bash
cd ~/tipiz-vps-admin
git pull
npm install
pm2 restart tipiz-admin --update-env
pm2 save
```

Check logs after deployment:

```bash
pm2 logs tipiz-admin --lines 100
```

## 13. Troubleshooting

### Missing `.env` variables

Check the process environment and logs:

```bash
pm2 logs tipiz-admin --lines 100
```

The server exits immediately if `SESSION_SECRET` is missing.

### Port 3000 is already in use

Find the listener:

```bash
sudo ss -ltnp | grep ':3000'
```

Then stop the conflicting process or change `PORT` in `.env`.

### FFmpeg or ffprobe is missing

```bash
sudo apt install -y ffmpeg
which ffmpeg
which ffprobe
```

### R2 upload fails

Verify:

- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_ENDPOINT`
- `R2_BUCKET_NAME`
- R2 credential permissions

### Telegram upload fails

Check:

```bash
sudo docker ps
sudo docker logs --tail 100 telegram-bot-api
pm2 logs tipiz-admin --lines 100
```

Verify `TG_BOT_TOKEN`, `TG_CHAT_ID`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` and `TG_API_BASE_URL`.

### Subtitle validation fails

The uploaded subtitle must:

- end in `.srt` or `.vtt`
- not be empty
- contain valid timestamp cues and subtitle text

### Disk is full

Inspect disk and temporary files:

```bash
df -h
du -sh ~/tipiz-vps-admin/temp ~/tipiz-vps-admin/data
```

Remove only stale temporary files after confirming no job is processing:

```bash
find ~/tipiz-vps-admin/temp -type f -delete
```

### Reset PM2 startup configuration

```bash
pm2 unstartup
pm2 startup
pm2 save
```

## 14. Backup

Back up at minimum:

- `~/tipiz-vps-admin/.env`
- `~/tipiz-vps-admin/data/queue.json`
- Nginx and Certbot configuration

Example local backup commands:

```bash
mkdir -p ~/tipiz-backup
cp ~/tipiz-vps-admin/.env ~/tipiz-backup/.env.backup
cp ~/tipiz-vps-admin/data/queue.json ~/tipiz-backup/queue.json.backup
```

Keep `.env` backups encrypted and do not upload them to public storage.
