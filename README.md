# Lab Equipment Loan on Cloudflare

This is the Power Apps loan system rebuilt as one Cloudflare Worker. The Worker serves a plain HTML/JS front end and a small JSON API, and stores data in a D1 (SQLite) database. There's no build step and no framework.

**Students** sign in with their NUS student email (it must end in `@u.nus.edu`). The first time, they enter their full name, matriculation number (`A0123456X`) and a 4–6 digit PIN. Each email and each matric number can be registered only once, but two students can share a name. After that, students can switch to **Face ID / fingerprint / screen lock** (a passkey), so on that phone they just tap to sign in. They stay signed in for 90 days.

On a student's first loan, the Counter asks the technician to compare the **student card** with the name and matric number on screen. The button reads "Card checked · issue", and pressing it marks the student as checked for good. A student who forgets their PIN or loses their phone goes to the counter: the technician finds them under **Students**, taps **Reset sign-in**, and gives them a 6-digit code (valid 15 minutes) so they can choose a new PIN. Five wrong PINs lock the account for 15 minutes.

**Opening hours and limits.** Students can register, submit loans, cancel loans and send requests only from **08:00 to 20:00 Singapore time**. Viewing loans and the Counter work at any time. Each student can have at most 2 loans waiting for the technician, 5 new loans a day, 5 edit/return requests a day, 10 projects and 20 items per loan. On top of that, each IP address is allowed 60 API calls a minute, and 10 a minute on the sign-in endpoints. Change these in `wrangler.toml` under `[vars]` and `[[ratelimits]]`.

**Technicians** can open the Counter only if their email is on the `TECHNICIANS` list. They type their email, get a 6-digit code by email (valid for 10 minutes, 5 tries, one new code per minute), and stay signed in for 12 hours. Every confirm and close records the technician's name.

## What it does
| Tab | Who | What |
|---|---|---|
| **New loan** | Student | Pick a saved project, add one or more items with quantities, choose "end of semester" or a specific return date, then submit. |
| **My loans** | Student | Shows each loan with its status (Pending / Issued / Returned / Rejected / Lost / Damaged) and its items. From here the student can send **Request edit** (a new return date and/or a note) or **Request to return**, and can cancel an open request or a loan that hasn't been collected yet. |
| **My projects** | Student | Add, edit or archive projects (module, project code, supervisor). |
| **Counter** | Technician | Has four sections. **Waiting for confirmation**: Confirm & issue (one tap; on a student's first loan it's "Card checked · issue") or Reject. **Student requests**: Accept or Decline. Accepting a return marks everything Returned; accepting an edit moves the due date. **Out on loan**: close any single item as Returned, Lost or Damaged; overdue items show in red. **Students**: search by matric number, email or name to mark a card as checked or reset someone's sign-in. The page refreshes itself every 30 seconds. |

## Deploy
You need Node.js (LTS, from nodejs.org), a free Cloudflare account, and a free Brevo account to send the technician codes.

**1. Set up the email sender (Brevo, 300 emails/day free)**
1. Sign up at brevo.com.
2. Go to **Senders, domains & dedicated IPs → Senders**, add the address the codes should come from (your Gmail works), and click the verification link Brevo emails you.
3. Go to **SMTP & API → API keys** and create a key.

**2. Edit `wrangler.toml`**
- `TECHNICIANS`: the people allowed into the Counter, e.g. `"Siti Rahman <siti@nus.edu.sg>, Ali <ali@nus.edu.sg>"`
- `MAIL_FROM`: the sender address you verified in Brevo
- `SEMESTER_END`: the last day of the semester

**3. Deploy** (run these in the project folder, the one with `package.json`)
```bash
npm install
npx wrangler login                    # opens the browser once
npx wrangler d1 create lab-loan       # copy the database_id it prints
#   → paste it into wrangler.toml in place of REPLACE_WITH_YOUR_D1_ID
npm run db:migrate                    # creates the tables in the cloud DB
npx wrangler secret put BREVO_API_KEY # paste the Brevo key when asked
npm run deploy                        # prints your https://lab-loan.<you>.workers.dev URL
```
To add or remove a technician, edit `TECHNICIANS` and run `npm run deploy` again. A removed technician loses access straight away.

Code emails from a Gmail sender sometimes land in NUS junk mail. Ask technicians to mark the first one "Not junk".

## Run locally
Create a file called `.dev.vars` next to `wrangler.toml`:
```
DEV_SHOW_CODE="1"
TECHNICIANS="Test Tech <test@nus.edu.sg>"
```
Add `OPEN_TIME="00:00"` and `CLOSE_TIME="24:00"` to it if you're testing outside 08:00–20:00.
Then run `npm run dev` and open http://localhost:8787. Passkeys work on `localhost` too. With `DEV_SHOW_CODE`, no email is sent and the code appears on the Counter page. Never set it on the live site.

## How strong is the student check?
Nobody proves they own the email address. Instead, the student card is checked once in person, and after that only the PIN or passkey on the student's phone can use the account. Someone could register with another student's email, but the card check at the counter catches it before any equipment leaves. If you later want students to confirm their email too, the technicians' emailed-code login can be reused (Brevo's free plan allows 300 emails a day).

## Files
- `src/worker.js`: the API and all the rules (opening hours, limits, PIN/passkey sign-in, counter actions).
- `public/`: the phone-first UI. `public/vendor/webauthn.js` is a bundled copy of `@simplewebauthn/browser`, so there's no build step.
- `migrations/`: `0001_init.sql` (students, projects, loans, items, technician sign-in) and `0002_student_signin_and_limits.sql` (PIN, passkeys, ID check, reset codes). `npm run db:migrate` applies whichever ones are new.
