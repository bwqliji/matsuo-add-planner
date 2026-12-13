# MATSUO ADD PLANNER — матрица готовности

Обновлено: 2026-12-10

Этот файл отделяет написанный код от функций, которые реально подключены и проверены в Cloudflare. Наличие маршрута в Worker не означает, что он уже работает в развёрнутом приложении.

## Реализовано в исходниках Worker
| Область | Маршруты / функции | Ограничение |
|---|---|---|
| Проверка и вход | GET /api/health; bootstrap, login, logout, me | Требует D1, миграций и Worker Secrets |
| Календарь и назначения | GET /api/v1/calendar; generate; PATCH /schedule-items/{id}; transfer; status | Серверная логика, ручные изменения, история и права есть; runtime-проверка впереди |
| Материалы и файлы | CRUD /api/v1/materials; POST/PUT/GET/DELETE /api/v1/files | Файлы в отдельной D1 MEDIA; runtime-проверка впереди |
| Пользователи и права | /api/v1/users; /permissions | Управление участниками и индивидуальные права; runtime-проверка впереди |
| Настройки напоминаний | GET/PUT /api/v1/reminder-settings/me | Время Europe/Moscow |
| Напоминания | GET /api/v1/reminders; snooze; dismiss | Нужны миграции 0004/0005 и runtime-проверка |
| Push-подписки | GET /api/v1/push/public-key; GET/POST/DELETE /api/v1/push/subscriptions | Интерфейс подписки устройства, CSRF, привязка к пользователю; нужна миграция 0010 и VAPID_PUBLIC_KEY |
| Рабочий день, архив, отчёты | /api/v1/workdays; /archive; /statistics; /audit; /backup/export | Реализовано в исходниках; runtime-проверка впереди |
| Уведомления | push subscriptions; `/api/v1/telegram/*` → HTTP 410 | Telegram-интерфейс, API и Cron-доставка отключены; ожидает интеграции Web Push |

## Ещё не реализовано
- Web Push sender: VAPID JWT, ECDH/HKDF/AES-GCM payload encryption, доставка и очистка просроченных endpoints.
- Перевод Cron-доставки напоминаний с Telegram на push и безопасные повторные попытки.
- Полный Android runtime-тест: установка PWA, уведомления при закрытом приложении и заблокированном экране, snooze, отключение разрешения.
- Проверка серверной синхронизации, прав, файлов, отчётов и архива на тестовой Cloudflare D1.

## Состояние подключения
- Worker не развёрнут.
- Тестовая D1 и MEDIA D1 не подключены к Worker; миграции не применены.
- Pages Service Binding API не настроен.
- VAPID key pair не настроена.
- Web Push delivery не работает; Telegram-код не отключён.
- Cron не включён.
- Production deployment не выполнялся.

## Безопасная последовательность
1. Проверить CI и схему миграции 0010.
2. Создать изолированные test D1 и MEDIA D1; применить base schema и миграции 0002–0010 только к test DB.
3. Развернуть тестовый Worker и проверить авторизацию, CSRF, права, календарь, материалы, отчёты и напоминания.
4. Реализовать Web Push sender, настроить VAPID только в Worker, проверить доставку на Android.
5. После end-to-end теста Web Push удалить оставшиеся legacy Telegram API, функции и таблицы отдельной миграцией.
6. Переносить production только после резервной копии и подтверждения пользователя.

Не применять тестовые миграции к рабочей базе и не удалять локальные данные браузера до подтверждённого импорта.
