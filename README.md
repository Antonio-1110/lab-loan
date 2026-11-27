# Lab Equipment Loan on Cloudflare

This is the Power Apps loan system rebuilt as one Cloudflare Worker. The Worker serves a plain HTML/JS front end and a small JSON API, and stores data in a D1 (SQLite) database. There's no build step and no framework.

**Students** sign in with their NUS student email (it must end in `@u.nus.edu`). The first time, they also enter their full name and matriculation number (`A0123456X`). Each email and each matric number can be registered only once, but two students can share a name. The app only checks that the email *looks* right. It doesn't send students a code.

**Technicians** can open the Counter only if their email is on the `TECHNICIANS` list. They type their email, get a 6-digit code by email (valid for 10 minutes, 5 tries, one new code per minute), and stay signed in for 12 hours. Every confirm and close records the technician's name.

## What it does
| Tab | Who | What |
|---|---|---|
| **New loan** | Student | Pick a saved project, add one or more items with quantities, choose "end of semester" or a specific return date, then submit. |
| **My loans** | Student | Shows each loan with its status (Pending / Issued / Returned / Rejected / Lost / Damaged) and its items. From here the student can send **Request edit** (a new return date and/or a note) or **Request to return**, and can cancel an open request. |
| **My projects** | Student | Add, edit or archive projects (module, project code, supervisor). |
| **Counter** | Technician | Has three sections. **Waiting for confirmation**: Confirm & issue (one tap) or Reject. **Student requests**: Accept or Decline. Accepting a return marks everything Returned; accepting an edit moves the due date. **Out on loan**: close any single item as Returned, Lost or Damaged; overdue items show in red. The page refreshes itself every 30 seconds. |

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
Then run `npm run dev` and open http://localhost:8787. With `DEV_SHOW_CODE`, no email is sent and the code appears on the Counter page. Never set it on the live site.

## Files
- `src/worker.js`: the API (`/api/...`) and the rules. This mirrors the Power Automate flows: confirm/reject only Pending items, close only Issued items, one open request per loan, requests only on issued loans, and no return dates in the past.
- `public/`: `index.html`, `style.css`, `app.js` (the phone-first UI, with tabs at the top and 52 px tap targets).
- `migrations/0001_init.sql`: the tables `students`, `projects`, `loans` (one row per loan, plus the request fields), `items` (one row per item, each with its own status), and `tech_codes` / `tech_sessions` for the Counter sign-in.

## Limits of the student sign-in
Students aren't sent a code, so someone who knows another student's `@u.nus.edu` email could sign in as them and see their loans. They still can't issue or close anything, because only verified technicians can. If that matters later, the same email-code login can be switched on for students, but at 300 emails a day on Brevo's free plan.
