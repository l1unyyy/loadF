# loadF | Sound

Музыкальный Telegram-бот и Mini App с поиском, избранным и персональной «Моей волной». Открыть мини-приложение можно через [@loadfbot](https://t.me/loadfbot).

## Возможности

- Поиск треков и исполнителей в мини-приложении. Inline-поиск в Telegram через `@loadfbot название трека`.
- «Моя волна» начинает подбор с выбранных исполнителей и учитывает реакции и историю прослушивания. Предзагрузка очереди помогает сократить паузы между треками.
- Избранное синхронизируется между устройствами одного Telegram-аккаунта. Сброс волны очищает избранное и локальные данные рекомендаций.
- Плеер с обложками, перемоткой, переключением треков, повтором и перемешиванием. Системные медиакнопки работают в клиентах, поддерживающих Media Session API.

## Как устроен проект

| Файл или каталог | Назначение |
| --- | --- |
| [main.py](main.py), [handlers.py](handlers.py) | Запуск бота через aiogram, обработка команд и inline-запросов |
| [audio_server.py](audio_server.py), [media_access.py](media_access.py) | HTTP API, проверка Telegram-сессии, выдача аудио и обложек, подпись inline-ссылок |
| [tracks_db.py](tracks_db.py) | Каталог и избранное в SQLite. Файл базы `tracks.db` создаётся рядом с кодом |
| [miniapp/](miniapp/) | Интерфейс на HTML, CSS и JavaScript, плеер и рекомендации |
| [importchannel.py](importchannel.py), [seed_tracks.py](seed_tracks.py), [add_covers.py](add_covers.py) | Импорт каталога из Telegram, пополнение каталога и обработка обложек |
| [deploy/Caddyfile.example](deploy/Caddyfile.example) | Пример HTTPS-конфигурации и защитных заголовков Caddy |

## Установка на VPS

Понадобятся Python 3.11+, FFmpeg, Caddy, домен с HTTPS и Telegram-бот с доступом к каналу каталога. Для публикации аудио у бота должны быть права на публикацию в канале.

Из папки проекта:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Создайте `.env` рядом с `main.py`:

```dotenv
BOT_USERNAME=loadfbot
TG_TOKEN=<токен основного бота>
TG_TOKEN_LOG=<токен бота для логов>
CHANNEL_ID=<ID канала каталога>
ADMIN_ID=<Telegram ID администратора>
AUDIO_BASE_URL=https://loadf-muz.duckdns.org
AUDIO_PORT=8080
```

В BotFather включите inline-режим и назначьте HTTPS-адрес мини-приложения. На Caddy публикуйте содержимое `miniapp/` из `/var/www/miniapp`. Запросы к `/api/*` и `/tracks/*` должны доходить до `127.0.0.1:8080`. Используйте [пример Caddyfile](deploy/Caddyfile.example) для сверки с текущим конфигом. Если ведёте журнал запросов, исключите query-строку `/tracks/*`, где находится временная подпись.

Для ручной проверки запуска выполните `.venv/bin/python main.py`. Откройте приложение через Telegram, чтобы получить сессию для каталога и воспроизведения.

## Работа 24/7 через systemd

Пример `/etc/systemd/system/loadf.service` для текущих путей VPS:

```ini
[Unit]
Description=loadF Telegram bot
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/root/loadF
ExecStart=/root/loadF/.venv/bin/python /root/loadF/main.py
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Остановите вручную запущенный экземпляр бота перед включением сервиса. Выполните команды на VPS от имени root:

```bash
systemctl daemon-reload
systemctl enable --now loadf
systemctl status loadf caddy --no-pager
```

После обновления серверных файлов и `miniapp/` перезапустите бота через `systemctl restart loadf`. Для просмотра логов используйте `journalctl -u loadf -f`. При переносе проекта сохраните `.env` и резервную копию `tracks.db` отдельно от исходников.

## Проверки

```bash
.venv/bin/python -m pip check
.venv/bin/python -m py_compile *.py
node --check miniapp/script.js
.venv/bin/python tests/security_smoke.py
```

Интеграционный тест использует временную SQLite и тестовые данные Telegram. Он проверяет авторизацию, срок действия подписанных ссылок, поиск, очередь, обложки, выдачу диапазонов аудио и изоляцию избранного. После развёртывания проверьте поиск, запуск трека и перемотку в Telegram.

## Условия и поддержка

Добавляйте в каталог записи, для которых у вас есть права на распространение выбранным способом. [Условия использования](miniapp/terms.html) · [Поддержка в Telegram](https://t.me/helploadf_bot)
