# TwChat server

Минимальный backend для реальных сообщений TwChat.

## Что делает
- Проверяет Twitch access token через Twitch Helix (/helix/users).
- Хранит пользователей/чаты/сообщения в server/data.json.
- REST API + WebSocket (/ws) для новых сообщений.

## Запуск локально
1. Установите Node.js 18+.
2. В папке server:
   - npm install
   - npm start
3. Сервер запустится на http://localhost:3001
4. Проверка: http://localhost:3001/health -> {"ok":true}

Можно также запустить двойным кликом по start-server.bat (Windows).

## Подключение фронта
- Локально фронт использует http://localhost:3001 автоматически (когда сайт открыт на localhost).
- Для продакшена задайте URL сервера:
  - открыть сайт: https://twchat.surge.sh/?api=https://YOUR-SERVER
  - или в консоли браузера: localStorage.setItem('twchats-api-base','https://YOUR-SERVER')

## Деплой (чтобы работало у всех в мире)
localhost виден только вам. Для чата между разными городами/странами сервер нужен в интернете (HTTPS).

Вариант Render:
- Root Directory: server
- Build Command: npm install
- Start Command: npm start

После деплоя используйте ссылку:
https://twchat.surge.sh/?api=https://ВАШ-СЕРВЕР

## Важно
- Сейчас хранение в JSON-файле (MVP). Для продакшена лучше PostgreSQL.
- Сервер должен быть доступен по HTTPS/WSS.
- Пользователям ничего скачивать не нужно: они просто открывают ссылку.
