# Wdrożenie Kadr Studio

Właściciel uruchamia `START.cmd` na swoim komputerze z Windows. Agenci lokalni działają bez opłat za wywołania modeli. Po zalogowaniu na stronie właściciel widzi odsyłacz do własnej pracowni. Ten odsyłacz działa na komputerze z uruchomionym studiem.

Klient może przeglądać swoje konto i wcześniejsze prace. Publiczny generator wymaga opłaconych kredytów. Przed każdym zleceniem pokazuje koszt i prosi o jego zatwierdzenie. Projekt jest przygotowany do sprzedaży jednorazowych pakietów w PLN. Domyślna konfiguracja zamyka sprzedaż i generowanie dla klientów. Cena sprzedaży i wielkość pakietu pozostają do decyzji właściciela.

## Wdrożenie demonstracyjne

W Vercel wybierz katalog `web` i framework Next.js. W Supabase Auth ustaw adres strony i dozwolone przekierowania logowania. W SQL Editor nowego projektu wykonaj kolejno `credits.sql`, `free-only.sql`, `customer-access.sql`. W dotychczasowym projekcie wystarczy ostatnia migracja. Przy ponownym uruchomieniu migracji bazowej wykonaj cały zestaw w tej samej kolejności, przy wstrzymanej obsłudze żądań. Migracja przywraca blokadę starego mechanizmu rezerwacji i zachowuje wcześniejszą historię.

W panelu Supabase sprawdź potwierdzone konto właściciela i przypisz jego UUID. Tylko administrator bazy może wskazać właściciela. Poniższe polecenie wykonaj z właściwym identyfikatorem.

```sql
insert into public.kadr_operator(user_id)
values ('<UUID właściciela>'::uuid)
on conflict (singleton) do nothing;
select user_id from public.kadr_operator;
```

| Ustawienie serwerowe | Przeznaczenie |
| --- | --- |
| `KADR_HOSTED_ENABLED=1` | Logowanie i odczyt konta online |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` lub `SUPABASE_ANON_KEY` | Adres projektu i klucz publiczny do logowania |
| `SUPABASE_SECRET_KEY` lub `SUPABASE_SERVICE_ROLE_KEY` | Operacje serwera w Supabase |
| `KADR_CUSTOMER_SALES_ENABLED` | Brak wartości lub `0` zamyka zakupy i nowe zlecenia |

## Uruchomienie sprzedaży po ustaleniu cennika

Wybierz hosting dopuszczający sprzedaż usługi. Vercel ogranicza plan Hobby do użytku osobistego lub niekomercyjnego. [Warunki Vercel, sekcja 4](https://vercel.com/legal/terms)

1. Skonfiguruj konto handlowe Stripe oraz jednorazową cenę pakietu w PLN. Na serwerze ustaw `KADR_CREDIT_PACK_PRICE_ID`, `KADR_CREDIT_PACK_AMOUNT` (liczba groszy) i `KADR_CREDIT_PACK_CREDITS`. Panel weryfikuje aktywną cenę w Stripe przy tworzeniu sesji. `KADR_PUBLIC_ORIGIN` to adres HTTPS publicznego studia.
2. Ustaw `STRIPE_SECRET_KEY` i `STRIPE_WEBHOOK_SECRET` w sekretach serwera. W Stripe zarejestruj `/api/payments/webhook` dla zdarzeń `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded` oraz `charge.dispute.created`. Obsługa zakłada własne konto sprzedawcy Stripe i pakiet w jednej walucie. Wpłaty testowe nie zasilają publicznego generatora. [Dokumentacja Stripe](https://docs.stripe.com/checkout/fulfillment)
3. Sprawdź saldo, aktualne ceny i limity na koncie fal, ustaw `FAL_KEY` i losowy `CRON_SECRET` (co najmniej 32 znaki). Dostawca rozlicza generacje klientów na koncie operatora. Wpływy ze Stripe i saldo fal są osobnymi rozliczeniami. Jeden obraz 512 × 512 zużywa 4 kredyty studia, film 5 s bez dźwięku zużywa 42. Liczba kredytów jest ustawieniem aplikacji.
4. Po zatwierdzeniu warunków sprzedaży skonfiguruj rejestrację przez e-mail w Supabase, ustaw `KADR_CUSTOMER_SALES_ENABLED=1` i wdróż stronę. Klient widzi cenę pakietu i koszt generacji. Kwotę oraz walutę serwer sprawdza ponownie po potwierdzeniu wpłaty. Przy wstrzymaniu sprzedaży zachowaj klucze i webhook do rozliczenia rozpoczętych zakupów oraz odbioru opłaconych zleceń.

## Rozliczenia i wyniki

Historia konta i wyniki klientów są prywatne. Opłacony pakiet jest przypisany do jednego potwierdzonego konta. Stare przydziały administracyjne nie zasilają płatnych zleceń. Powtórzenie powiadomienia z kasy lub wysłanie ponowne tego samego zlecenia rozlicza operację tylko raz.

Jednoznaczne odrzucenie generacji zwraca kredyty. Utrata potwierdzenia po wysłaniu do fal wymaga sprawdzenia historii dostawcy przed ręcznym rozliczeniem. Powiadomienie o zwrocie lub sporze płatniczym wstrzymuje wydawanie kredytów do wyjaśnienia. Administrator sprawdza faktyczny zwrot i w jednej transakcji aktualizuje łączną wartość `kadr_purchases.revoked_credits` dla wpłaty i `reviewed_at` odpowiednich wpisów `kadr_payment_holds`.

Strona odświeża aktywne zlecenia w trakcie pracy. Odbiór w tle uruchamiany przez Vercel raz na dobę pobiera do pięciu oczekujących zadań na przebieg. Przy większym ruchu dostosuj częstotliwość do wolumenu i planu hostingu. Gotowe pliki trafiają do prywatnego zasobnika i można je otwierać za pomocą odświeżanych, pięciominutowych odsyłaczy.

## Testy

Uruchom `node deploy/test-customer-access.cjs`, `node deploy/test-purchases.cjs` i `node deploy/test-hosted.cjs`. W razie potrzeby wskaż istniejące moduły przez `KADR_PGLITE_MODULE`, `KADR_TYPESCRIPT_MODULE` oraz `KADR_STRIPE_MODULE`. Testy wykonują SQL w PGlite, sprawdzają podpisy za pomocą Stripe SDK i zapisują pliki testowe JPEG oraz MP4. Połączenia z kasą, fal, Supabase Auth i magazynem plików są symulowane.
