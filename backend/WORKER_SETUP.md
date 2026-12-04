# Настройка Worker (до развёртывания)

Этот документ описывает требуемые привязки для backend/src/worker.js. Worker пока не развёрнут; ничего из этого сейчас создавать или заполнять не нужно.

## Обязательные настройки

- D1 binding: имя DB, привязать только к тестовой D1 на этапе испытаний.
- APP_ORIGIN: точный origin интерфейса, например https://planner.example.com, без завершающего слеша. Не использовать пример как реальное значение.
- BOOTSTRAP_SECRET: случайный длинный секрет, хранить только в Cloudflare Worker Secrets. Не помещать его в GitHub, HTML или сообщения.
- RATE_LIMIT_SECRET: отдельный случайный секрет не короче 32 символов для HMAC-ключей ограничения входа. В D1 сохраняются только HMAC-значения, не IP-адреса и не логины.
- COOKIE_SAMESITE: Lax для одного сайта/общего registrable domain. None допустим только при действительно cross-site размещении; в этом случае обязательно HTTPS и корректная CORS-конфигурация.

## Маршруты первого этапа

- GET /api/health — состояние соединения с D1 и признак первичной настройки.
- POST /api/v1/auth/bootstrap — однократное создание Owner; требует Origin и X-Setup-Secret.
- POST /api/v1/auth/login — вход; устанавливает HttpOnly/Secure cookie и возвращает CSRF-токен.
- POST /api/v1/auth/logout — выход; требует cookie, правильный Origin и X-CSRF-Token.
- GET /api/v1/auth/me — профиль, роли, эффективные разрешения и новый CSRF-токен.
- GET /api/v1/projects — проекты при наличии calendar.view.
- GET /api/v1/calendar?from=YYYY-MM-DD&to=YYYY-MM-DD — календарь при наличии calendar.view; диапазон ограничен 93 днями.
- PATCH /api/v1/schedule-items/{id} — ручное изменение назначения при calendar.manage; обязательны CSRF и expectedVersion.
- POST /api/v1/schedule-items/{id}/transfer — передача задачи с причиной, проверкой tasks.transfer и записью истории.
- POST /api/v1/schedule-items/{id}/status — отправка, ручное подтверждение публикации или отмена.
- GET/PUT /api/v1/reminder-settings/me — персональное время напоминания (МСК).
- GET /api/v1/reminders — напоминания текущего пользователя со списком задач внутри группового напоминания.

## Текущие ограничения перед развёртыванием

- Исходники Worker содержат API календаря/ротации, назначения и передачи, статусов, пользователей/прав, материалов, закрытия рабочего дня, статистики, аудита, напоминаний и Telegram.
- Для материалов требуется приватный R2 binding `FILES`; загрузка ограничена 90 МБ, тип проверяется allowlist и сигнатурой.
- Telegram требует Worker Secrets `TELEGRAM_BOT_TOKEN` и `TELEGRAM_WEBHOOK_SECRET`; webhook и доставка написаны, но не настроены.
- Cron Trigger в шаблоне задан ежеминутно; в Cloudflare его ещё не включали.
- Миграции 0002–0009 не применены к Cloudflare D1. Их порядок проверяется в CI на SQLite, но runtime D1 ещё не тестировалась.
- Серверный календарь/материалы подключены в интерфейсе; старые локальные данные IndexedDB автоматически не импортируются и не удаляются.
- CI проверяет синтаксис, SQLite schema/migrations, API-контракт, Pages bridge и 14-дневный алгоритм. Это не заменяет тест на Cloudflare Workers/D1/R2.

## Безопасный порядок

1. Создать отдельную тестовую D1 и применить миграции 0002–0009 по порядку.
2. Создать отдельный приватный тестовый R2 bucket и добавить binding FILES.
3. Развернуть только тестовый Worker; задать BOOTSTRAP_SECRET, RATE_LIMIT_SECRET, TELEGRAM_BOT_TOKEN и TELEGRAM_WEBHOOK_SECRET как Worker Secrets.
4. Настроить Pages Service Binding API и точный APP_ORIGIN.
5. Проверить вход, CSRF, права, календарь, назначения, передачу, материалы/R2, workday close/reopen, отчёты, reminders и Telegram.
6. Только после успешного тестирования и резервной копии обсуждать production и импорт старых локальных данных.

Не применять миграции к рабочей базе и не очищать IndexedDB на устройстве пользователя.
## Связь Pages и Worker без cross-site cookies

Фронтенд вызывает API по относительному адресу `/api/v1`. Поэтому для основной схемы нужен same-origin мост:

1. Разместить статические файлы сайта из каталога `web/` в Cloudflare Pages.
2. Развернуть отдельный Worker из `backend/src/worker.js`, привязать к нему тестовую D1 как binding `DB`.
3. В настройках Cloudflare Pages открыть **Settings → Functions → Service bindings** и добавить binding с именем `API`, направленный на развернутый Worker.
4. Файл `functions/api/[[path]].js` проксирует запросы `/api/*` через этот binding. Браузер остаётся на домене Pages, поэтому cookie не требуется передавать между разными сайтами.
5. В Worker задать `APP_ORIGIN` ровно равным origin Pages (схема + домен, без завершающего слеша) и оставить `COOKIE_SAMESITE=Lax`.
6. Проверить `/api/health`, затем выполнить миграции на тестовой D1 и только после этого создавать Owner через форму в интерфейсе.

Шаблон параметров Worker находится в `backend/wrangler.toml.example`. Это именно шаблон: ID базы и домен-заглушку необходимо заменить. Секреты в него не добавлять.

## Первоначальное создание Owner

Когда `/api/health` отвечает `initialized: false`, интерфейс показывает форму создания владельца. Для неё предварительно должен быть установлен зашифрованный Worker Secret `BOOTSTRAP_SECRET`. Введите этот секрет непосредственно в одноразовую форму; интерфейс отправляет его заголовком `X-Setup-Secret` и не сохраняет. Пароль владельца — минимум 12 символов. После создания аккаунта выполните обычный вход.

Также обязателен отдельный Worker Secret `RATE_LIMIT_SECRET` длиной минимум 32 символа. Не используйте одинаковое значение для двух секретов.

## Важное ограничение

Пока нет реального подключения к Cloudflare D1/Worker, форма Owner и вход не заработают. Сначала использовать только отдельную тестовую базу. Не включать Cron и не переносить локальные данные, пока не пройдены тесты.


## R2 — закрытое хранилище материалов

Для загрузки файлов Worker ожидает R2 bucket binding с именем `FILES`. В тестовой конфигурации используйте отдельный bucket, например `matsuo-add-planner-files-test`; не подключайте production bucket к тестовому Worker.

Перед включением файлового API:
1. Создайте отдельный приватный R2 bucket в Cloudflare.
2. Добавьте binding `FILES` к Worker.
3. Примените миграции 0002–0006 к отдельной тестовой D1 в порядке номеров.
4. Проверьте загрузку, скачивание, несовпадение размера, истечение pending-загрузки и удаление файла.
5. Не публикуйте bucket и не включайте публичный доступ к объектам.

Файловый API использует двухэтапную загрузку: POST `/api/v1/files` создаёт короткоживущую запись, PUT `/api/v1/files/{uploadId}/content` передаёт поток в R2. Только после проверки фактического размера создаётся запись `files`. Файлы выдаются через авторизованный GET `/api/v1/files/{fileId}/content`.


## Cron Trigger

В шаблоне `backend/wrangler.toml.example` указан Cron `* * * * *` (раз в минуту). Он нужен для:
- выдачи персональных напоминаний в выбранное время по Москве;
- автоматического закрытия предыдущего рабочего дня в 06:00 МСК;
- очистки просроченных pending-загрузок и старых ограничителей входа.

Не включать Cron на рабочей среде до применения миграций 0002–0006 и проверки всех задач scheduled handler на отдельной тестовой D1/R2.


## Telegram Bot

Для Telegram-интеграции нужны Worker Secrets:
- `TELEGRAM_BOT_TOKEN` — токен @MatsuoAddPlannerBot;
- `TELEGRAM_WEBHOOK_SECRET` — случайная строка 32+ символов, используемая для проверки входящих webhook.

После применения миграции 0007:
1. Добавьте оба значения в Worker Secrets, не в `wrangler.toml`, GitHub или HTML.
2. Убедитесь, что `APP_ORIGIN` указывает на публичный HTTPS-домен сайта, а Pages Service Binding проксирует `/api/v1/telegram/webhook` к Worker.
3. Войдите в сайт под Owner/Admin и нажмите «Зарегистрировать Telegram webhook» в настройках Telegram.
4. Каждый участник отдельно получает одноразовый код в своём аккаунте и отправляет боту `/link КОД` в личном чате.
5. Проверяйте отправку напоминаний на тестовом аккаунте; в группы и неавторизованные чаты напоминания не рассылаются.

Webhook принимает только запросы с точным заголовком `X-Telegram-Bot-Api-Secret-Token`. Привязка хранит Telegram ID пользователя, а не пароль или токен бота. Код привязки действует 10 минут и хранится в D1 только в виде SHA-256 хеша.

Миграция 0008 добавляет `slot_order` для сохранения порядка исходного 14-дневного шаблона. Применяйте её после 0007.

Миграция 0009 добавляет серверную отметку «Рассылка сделана», не связанную с закрытием рабочего дня или статусом публикации.


## Автоматизированный тестовый деплой из GitHub Actions

Добавлен ручной workflow `.github/workflows/deploy-test.yml`. Он разворачивает отдельный Worker `matsuo-add-planner-api-test`, применяет базовую схему и миграции 0002–0009 к отдельной тестовой D1 и настраивает секреты. Production Worker и production D1 он не меняет.

Перед первым запуском один раз создайте в Cloudflare:
- тестовую D1 с именем `matsuo-add-planner-test` и скопируйте её Database ID;
- отдельный R2 bucket с именем `matsuo-add-planner-files-test`;
- отдельный тестовый Pages project/домен. Не используйте production Pages domain для тестовой привязки.

В GitHub репозитории откройте **Settings → Secrets and variables → Actions** и добавьте Secrets:
- `CLOUDFLARE_API_TOKEN` — API token с правами Workers Scripts:Edit, D1:Edit и R2 Storage:Edit;
- `CLOUDFLARE_ACCOUNT_ID`;
- `D1_TEST_DATABASE_ID`;
- `BOOTSTRAP_SECRET` — случайная строка не короче 32 символов;
- `RATE_LIMIT_SECRET` — отдельная случайная строка не короче 32 символов;
- при готовности Telegram: `TELEGRAM_BOT_TOKEN` и `TELEGRAM_WEBHOOK_SECRET`.

В разделе **Variables** добавьте `APP_ORIGIN_TEST` — точный HTTPS origin тестового Pages сайта без завершающего слеша.

Запуск: **Actions → Deploy test Worker (manual) → Run workflow**. Первый запуск оставьте с `enable_cron=false`; включайте Cron только после проверки тестовой D1. После деплоя в настройках тестового Pages project добавьте Service Binding с именем `API`, направленный на Worker `matsuo-add-planner-api-test`. Это нужно только тестовому Pages project.

Workflow не запускается автоматически и не разворачивает production. Не помещайте production D1 ID, production R2 bucket или production bot token в тестовые Secrets.
