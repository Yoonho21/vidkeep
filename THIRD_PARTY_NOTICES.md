# Third-party notices

VidKeep includes the following open-source components.

| Component | Version | License | Source |
|---|---|---|---|
| m3u8-parser | 7.2.0 | Apache-2.0 | https://github.com/videojs/m3u8-parser |
| mpd-parser | 1.3.1 | Apache-2.0 | https://github.com/videojs/mpd-parser |
| mux.js | 6.3.0 | Apache-2.0 | https://github.com/videojs/mux.js |
| @xmldom/xmldom (via mpd-parser) | - | MIT | https://github.com/xmldom/xmldom |
| libav.js (remux-cli variant, @imput/libav.js-remux-cli) | 6.8.7 | LGPL-2.1-or-later (FFmpeg: LGPL-2.1-or-later) | https://github.com/imputnet/libav.js , https://github.com/Yahweasel/libav.js , https://ffmpeg.org |

libav.js/FFmpeg is shipped unmodified as separate files in `vendor/libav/` and loaded dynamically,
so it can be replaced by the user. Its complete corresponding source code is available at the URLs above.
