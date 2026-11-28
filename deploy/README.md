# Kadr Studio na Vercel

Na produkcji otwórz **Otwórz lokalną pracownię** na komputerze, na którym działa `START.cmd`. Obrazy, filmy i dźwięk powstają na tym komputerze. Strona Vercel udostępnia odsyłacz do pracowni także przed zalogowaniem.

## Archiwum konta

Supabase umożliwia logowanie do istniejącego konta hasłem lub linkiem e-mail, odczyt salda, historii oraz pobranie zapisanych wcześniej plików. Archiwum udostępnia czasowe linki właścicielowi pliku po sprawdzeniu sesji i prywatności zasobnika. Można odświeżyć link po jego wygaśnięciu. Nowe lokalne projekty zapisują się na dysku użytkownika.

| Zmienna produkcyjna Vercel | Znaczenie |
| --- | --- |
| `KADR_HOSTED_ENABLED` | `1` uruchamia dostęp do konta Supabase |
| `SUPABASE_URL` | Adres HTTPS własnego projektu |
| `SUPABASE_PUBLISHABLE_KEY` lub `SUPABASE_ANON_KEY` | Klucz publiczny do logowania |
| `SUPABASE_SECRET_KEY` lub `SUPABASE_SERVICE_ROLE_KEY` | Klucz serwerowy do odczytu archiwum i podpisywania odsyłaczy |

W Vercel wybierz repozytorium `Seb1123-Lss/kadr-studio`, katalog główny `web` i framework Next.js. W Supabase Auth ustaw adres witryny na produkcyjną domenę pracowni. W projekcie Supabase kolejno zastosuj `credits.sql` i `free-only.sql`. Na istniejącej bazie po wcześniejszym zastosowaniu `credits.sql` uruchom `free-only.sql`, która blokuje rezerwacje także dla poprzednich wdrożeń. Po każdym ponownym zastosowaniu `credits.sql` wykonaj również `free-only.sql`. Migrację zabezpieczającą można powtórzyć.

## Kontrakt HTTP

- `GET /api/hosted/status` podaje `mode: "local-only"`, pustą listę operacji generowania oraz osobne pole `account_configured` dla archiwum.
- `GET /api/hosted/jobs` i `GET /api/hosted/jobs/<id>` korzystają z sesji Supabase i zwracają dane danego konta. Odczyt szczegółów gotowego pliku wystawia link na 5 minut.
- `POST /api/hosted/jobs` zawsze zwraca HTTP 403, również dla dawnego formularza z ważną sesją, kredytami i zgodą.
- `GET /api/cron/collect` zwraca HTTP 410. Konfiguracja Vercel nie zawiera harmonogramu odbioru zewnętrznych generacji.

Test `node deploy/test-hosted.cjs` sprawdza archiwum, izolację kont, brak płatnych wywołań i brak rezerwacji przy próbie użycia starego klienta. Korzysta z PGlite i TypeScript. Ścieżki do istniejących modułów możesz wskazać zmiennymi `KADR_PGLITE_MODULE` i `KADR_TYPESCRIPT_MODULE`.
