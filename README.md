# SaveClip

Website pengunduh video/foto dari link TikTok, Instagram, Pinterest, YouTube, dan Facebook.

## Kebutuhan server
- Node.js 18 atau lebih baru
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) (wajib)
- ffmpeg (untuk menggabung video+audio dan membuat MP3)

Website ini butuh server (VPS, Railway, Render, dll). Tidak bisa jalan di hosting statis seperti GitHub Pages atau Netlify biasa, karena browser tidak boleh mengambil data langsung dari platform tersebut.

## Menjalankan
```
node server.js
```
Buka http://localhost:3000

Tidak ada `npm install`; server hanya memakai modul bawaan Node.

## Pengaturan (opsional, lewat environment variable)
- `PORT` : port server (default 3000)
- `YTDLP_PATH` : lokasi yt-dlp bila tidak ada di PATH
- `YTDLP_COOKIES` : path file cookies.txt, berguna bila Instagram/Facebook meminta login
- `TRUST_PROXY=1` : aktifkan bila di belakang reverse proxy (Nginx, Cloudflare) agar pembatasan per-IP akurat

## Perawatan
Platform sering mengubah sistemnya. Jika tiba-tiba gagal, perbarui yt-dlp:
```
yt-dlp -U
```

## Keamanan bawaan
- Hanya domain lima platform di atas yang diterima
- yt-dlp dipanggil tanpa shell (tidak rawan command injection)
- Batas 20 permintaan/menit per IP, maksimal 3 unduhan bersamaan, ukuran file maksimal 500 MB
- File sementara dihapus otomatis setelah dikirim

## Catatan hukum
Gunakan hanya untuk konten milik sendiri atau yang sudah mendapat izin pemiliknya. Mengunduh dan mengunggah ulang karya orang lain dapat melanggar hak cipta dan ketentuan layanan platform.
