# Wersja internetowa z kredytami

Pracownia przyjmuje opisy i generuje pojedynczy obraz JPEG 512 × 512 przez FLUX 1.1 Pro. Użytkownik loguje się do konta Supabase, dostaje wycenę i zatwierdza zlecenie. Aplikacja obciąża jego saldo czterema kredytami. Jednostka rozliczeniowa studia to 0,01 USD za kredyt. fal podaje 0,04 USD za rozpoczęty megapiksel. Przed włączeniem płatnych zleceń sprawdź aktualną stawkę na swoim koncie. Opłaty planów Vercel i Supabase zależą od wykorzystania. [Model i cennik fal](https://fal.ai/models/fal-ai/flux-pro/v1.1).

## Uruchomienie na serwerze

1. We własnym projekcie Supabase wykonaj całą migrację z `deploy/credits.sql`. To tworzy tabele, funkcje transakcyjne i prywatny zasobnik `kadr-results`. Można uruchomić migrację ponownie.
2. W Supabase Auth utwórz konto z adresem e-mail i hasłem. Saldo nowego konta wynosi zero. Doładowanie wykonuje administrator w SQL Editor, podstawiając identyfikator konta z Auth. Przy ponowieniu tej samej operacji użyj tego samego identyfikatora wpłaty.
3. Na serwerze aplikacji ustaw zmienne z tabeli i uruchom nowe wdrożenie. Środowisko hostowane pokazuje stronę konfiguracji, dopóki połączenie z bazą i prywatnym zasobnikiem nie przejdzie kontroli.
4. Zaloguj się i sprawdź widoczne saldo. Kliknięcie „Wygeneruj obraz” po akceptacji kosztu korzysta z rzeczywistego konta fal. Zanim użytkownik to zrobi, klucze pozostają wyłącznie w środowisku serwera, poza publicznym kluczem aplikacji Supabase.

| Zmienna | Wartość |
| --- | --- |
| `KADR_HOSTED_ENABLED` | `1` po konfiguracji kont i kredytów |
| `SUPABASE_URL` | Adres HTTPS projektu Supabase |
| `SUPABASE_ANON_KEY` | Publiczny klucz `sb_publishable_…` lub JWT z rolą `anon` |
| `SUPABASE_SERVICE_ROLE_KEY` | Serwerowy klucz administracyjny Supabase |
| `FAL_KEY` | Klucz serwerowy fal z dostępem do FLUX 1.1 Pro |

Przykład polecenia administratora do naliczenia 20 kredytów po uzgodnieniu wpłaty.

```sql
select public.kadr_grant('<UUID konta>'::uuid, 20, '<unikalny identyfikator wpłaty>');
```

Konto użytkownika i sesję weryfikuje Supabase Auth. Serwer ogranicza listy, zadania i wyniki do identyfikatora zalogowanego użytkownika. Obraz trafia do prywatnego zasobnika w katalogu właściciela. Podpisany odsyłacz jest ważny 5 minut. Osoba mająca ten odsyłacz może odczytać plik do jego wygaśnięcia. Kopia na infrastrukturze fal podlega retencji konta dostawcy. [Supabase Auth](https://supabase.com/docs/reference/javascript/auth-getuser) · [Podpisane odsyłacze](https://supabase.com/docs/reference/javascript/storage-from-createsignedurl) · [Kolejka oraz przechowywanie wyników fal](https://fal.ai/docs/documentation/model-apis/inference/queue).

## Rozliczenie i odzyskiwanie

Baza rezerwuje kredyty oraz przyznaje pojedyncze prawo do wysłania zadania w jednej transakcji z blokadą portfela. Ten sam `request_id` i opis zwracają poprzednie zadanie. Zmiana opisu pod istniejącym identyfikatorem powoduje błąd 409. Limit wynosi pięć nowych zadań na konto w ruchomym oknie 60 sekund. Wyraźne odrzucenie żądania zwraca kredyty raz.

Przy zerwanym połączeniu w momencie płatnego wysłania zadanie może uzyskać status `uncertain`. Rezerwacja zostaje przy zadaniu, a ponowienie z jego identyfikatorem odczytuje stan. Administrator porównuje czas i zadanie z historią fal. Jeśli znalazł przyjęte zlecenie, podpina istniejący numer dostawcy. Jeśli potwierdził odrzucenie, rozlicza zwrot.

```sql
-- Po potwierdzeniu istniejącego numeru w fal
select public.kadr_update('<UUID konta>', '<UUID zadania studia>', 'queued', '<UUID zlecenia fal>');

-- Po potwierdzeniu odrzucenia przez fal
select public.kadr_update('<UUID konta>', '<UUID zadania studia>', 'failed', null, null, 'Zweryfikowano odrzucenie przez fal.');
```

Zalogowany klient odpytuje stan zadania i wznawia odbiór po powrocie do pracowni. Takie zapytanie pobiera ukończony plik do własnego zasobnika. Częstotliwość sprawdzania dostawcy jest ograniczona transakcyjną rezerwacją odczytu co 12 sekund na zadanie. Gdy użytkownik zamyka stronę na dłużej niż okres przechowywania wyniku w fal, może być potrzebna interwencja administratora. Przy produkcji wymagającej odbioru podczas całkowitej nieobecności użytkowników zastosuj niezależnego odbiorcę zdarzeń lub okresowe przetwarzanie serwerowe.

## Testy

Program `deploy/test-hosted.cjs` uruchamia właściwą migrację i funkcje SQL w PGlite (PostgreSQL w WebAssembly). Uruchom go w środowisku developerskim Node z pakietami `@electric-sql/pglite` i `typescript`, albo ustaw `KADR_PGLITE_MODULE` i `KADR_TYPESCRIPT_MODULE` na lokalne ścieżki do tych modułów.

```text
node deploy/test-hosted.cjs
```

Sprawdzono powtórzenie migracji, zerowe saldo, doładowanie, dziesięć równoległych wywołań rezerwacji, jednorazowy debet i zwrot, limit tempa, odcięcie bezpośredniego dostępu klienta, izolację właściciela, wymaganą zgodę, odbiór wyniku, podpisany odsyłacz i zachowanie po utracie potwierdzenia. PGlite wykonuje instrukcje na jednym połączeniu. Test integracyjny symuluje odpowiedzi HTTP usług Auth, Storage i fal. Test zużył zero płatnych wywołań zewnętrznych.
