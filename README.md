# GODSHOOTSPRIME website

A single-page static site: black-first portfolio, a three-step "how booking works" section, and a five-step inquiry that ends with the client's email so you can send a quote. No build step. It's made for Vercel: the pages are static, and the two small server functions in `api/` connect Backblaze (see "Going live" below).

All settings are in the `SETTINGS` block at the top of the script in `index.html`.

## Receiving inquiries

Every inquiry from the form is saved in the portal bucket and listed in the admin portal under **Inquiries** (with a "new inquiry" badge at the top), so none are lost even before email is set up.

To also get each one by email: create a free form at https://formspree.io (send it to godshootsprime@gmail.com) and paste its endpoint (looks like `https://formspree.io/f/abcdwxyz`) into **Email notifications** in the admin's Site text & settings. That one link emails you inquiries, client messages, signatures and selections. You can optionally also paste it into `FORM_ENDPOINT` in `index.html` to send a copy straight from the browser.

Inquiries include the category, details, date, location, budget, notes, name, email, phone and whether they want updates. Use "Reply by email" in the admin to answer with your quote.

Budget ranges are in `CURRENCY_BUDGETS` if you want a different currency or ranges.

## Your photos

Once Backblaze is connected (see "Going live"), the site loads your portfolio straight from the website bucket and the files below are only a fallback.

- Hero image: `images/hero.jpg`
- Galleries: `images/events/01.jpg` ... `06.jpg`, and the same for `couples`, `fashion`, `boudoir`.
- Change captions or add more photos in the `GALLERIES` list. Any photo that can't be found shows a grey placeholder.
- Export around 2400px on the long edge, JPEG quality ~80.

## Portfolio (admin → Portfolio)

The public portfolio is managed in the admin under **Portfolio**, from a phone or laptop:
- Pick a category (Fashion, Events, Couples, Boudoir) and drag photos onto the page or tap **Add photos**. They go straight into that category's folder in the website bucket at full size, with the web sizes made in your browser so the site shows them right away.
- The first photo in a category is its main photo, shown big at the top of that gallery.
- Order starts as the automatic mix. Drag a photo (on a phone, press and hold) or use **Move to top / Move to end** to set your own order; **Go back to automatic mix** undoes it.
- Tap photos to select them: **Make main photo**, **Use on front page**, move, or **Delete**.

Changes show on the site within about two minutes. The choices are saved in the website bucket at `_site/portfolio-settings.json`, and the finished list the site reads at `_site/portfolio.json`. Photos dropped straight into a folder in Backblaze still appear within the hour. The first upload may ask you to press **Finish setup** once (lets the page send photos to the website bucket).

## Print Archive sign-ups (prints/index.html)

The Print Archive isn't open yet. `/prints` is a "coming soon" page that collects emails. Every sign-up is saved in the portal bucket (`data/print-list/`) as a backup, and added to a Google Sheet once it's linked:

1. Make a new Google Sheet (e.g. "Print Archive list"). In row 1 type: `Date`, `Email`, `Name`, `Source`.
2. **Extensions → Apps Script**. Replace everything there with:

   ```js
   function doPost(e) {
     var d = JSON.parse(e.postData.contents);
     SpreadsheetApp.getActiveSpreadsheet().getSheets()[0]
       .appendRow([new Date(d.at || Date.now()), d.email, d.name || "", d.source || ""]);
     return ContentService.createTextOutput("ok");
   }
   ```
3. **Deploy → New deployment →** type **Web app**. Execute as **Me**, Who has access **Anyone**. Deploy, allow access, and copy the **Web app URL** (ends in `/exec`).
4. Paste it into the admin portal: **Site text & settings → Print Archive sign-ups (Google Sheet link)**.

The finished gallery version of the archive (not live) is kept outside the site folder, in `print-archive-draft/`.

## Contact details

Edit `CONTACT` (email and Instagram shown in the footer).

## Client galleries (client.html + admin.html)

Clients sign in at `client.html` with their folder's password (or Google, once set up). On a phone, "Download all" opens the share sheet ten photos at a time (Save Images puts them in Photos) instead of building one huge zip, which crashed iPhones. Each folder has three sections: **Select** (proofs they tick and send back), **Finals** (edited images) and **Downloads** (JPEGs). The main site links to it as "Clients" and "Client login".

You manage everything at `admin.html` (also linked as "Photographer sign-in" under the client sign-in). The first visit asks you to set an admin password. From there you can:
- Make a folder per client or event, set its password, shoot details and date.
- Upload photos into Proofs, Finals and Downloads: drag them (or whole folders) anywhere onto a client's page, or choose files. A drop screen lets you aim at a section, then a folder. Photos go straight to the portal bucket at full size, three at a time, each with its own progress bar; there's a Stop button, photos already in that section are skipped, and one that fails can be tapped to try again.
- Sort photos into camera folders (Proofs, Finals and Downloads share the same folders). With "Sort new photos by camera" on, each JPEG goes into a folder named after the camera that took it (read from the photo itself), and a new camera gets its own folder. You can also make, rename and delete folders, drop straight into one, or drag a photo onto a folder to move it. Deleting a folder never deletes photos. "Show folders to your client" adds the folders as filters in their gallery.
- Set how many edits they can select and how many photos they can download.
- Turn the download timer on or off and set its number of days (counted from the client's first sign-in), restart it, or reopen it.
- Turn on a share link for events: anyone with the link gets in without a password and sees Finals and Downloads.
- See the selection a client sent, and copy the file names.
- Change any wording, per folder or as a site-wide default (Site text & settings).

### Contracts and messages

Each client folder in the admin portal also has:
- **Contract:** write or paste an agreement (it starts from your template in Site text & settings, filled in with the client's name, shoot, date and location) and send it. The client reads it in their gallery under Contract and signs with their typed name and a drawn signature. Sent contracts can't be edited, only withdrawn while unsigned. Signed ones show who signed and when, and can be printed or saved as PDF.
- **Messages:** a back-and-forth with the client. They write under Messages in their gallery and you reply in their folder.

Notifications: the admin portal shows a "new messages" badge and tags each folder. In Site text & settings you can turn on desktop alerts, and add a Formspree endpoint to get an email whenever a client messages you, signs or sends a selection. Formspree works today, even before the backend is connected.

The sample contract template is a starting point only. Have a lawyer review your terms.

**Preview mode.** Until Backblaze is connected, everything is saved in the browser you're using, with a demo client (password `demo`). That's handy for trying things out, but clients on other devices can't see it. Once the steps below are done, the pages switch to live mode on their own.

## Going live: Vercel + Backblaze + Google sign-in

Nothing secret ever goes in the pages. The Backblaze keys and your admin password live in Vercel's settings, and only the functions in `api/` can read them.

### 1. Backblaze (B2 Cloud Storage, not Personal Backup)

Two private buckets:
- **Website bucket** (e.g. `godshootsprime-site`): top-level folders `events`, `couples`, `fashion`, `boudoir`. Photos you drop in show up on the site within about an hour, mixed so shots from the same shoot are spread out (the order stays the same on every visit). A name like `03-golden-hour.jpg` becomes the caption "Golden hour"; camera names like `IMG_1234.jpg` get no caption. The front-page photo is `HERO_FILE` in `api/portfolio.js`, and the large photo that opens each category is `CATEGORY_HEROES` in the same file (a file name per category; empty uses the first photo of the mix).
- **Portal bucket** (e.g. `godshootsprime-portal`): leave it empty. The site fills it with client folders, photos, contracts and messages.

Then **Application Keys → Add a New Application Key**, twice:
- `site-read`: only the website bucket, **Read Only**.
- `portal`: only the portal bucket, **Read and Write**.

Each shows a **keyID** and an **applicationKey** once. Copy both straight into Vercel (next step). Also note the bucket's **Endpoint** on the Buckets page (looks like `s3.us-west-004.backblazeb2.com`).

### 2. Google sign-in for clients

1. https://console.cloud.google.com → new project "GODSHOOTSPRIME".
2. **APIs & Services → OAuth consent screen**: External, app name GODSHOOTSPRIME, your Gmail as support email. Publish it.
3. **Credentials → Create credentials → OAuth client ID → Web application**. Authorized JavaScript origins: `https://godshootsprime.com` and `https://www.godshootsprime.com`.
4. Copy the **Client ID** (ends in `.apps.googleusercontent.com`).

In each client folder in the admin portal, type the client's Gmail (or any Google account email) under "Client emails for Google sign-in". They tap **Continue with Google** and land in their gallery. The folder password still works too.

### 3. Vercel environment variables

Project → Settings → Environment Variables:

| Name | Value |
|---|---|
| `B2_ENDPOINT` | the endpoint, e.g. `s3.us-west-004.backblazeb2.com` |
| `PORTAL_BUCKET` | portal bucket name |
| `PORTAL_KEY_ID` / `PORTAL_KEY` | the `portal` keyID / applicationKey |
| `SITE_BUCKET` | website bucket name |
| `SITE_KEY_ID` / `SITE_KEY` | the `site-read` keyID / applicationKey |
| `ADMIN_PASSWORD` | your admin portal password (long) |
| `SESSION_SECRET` | any long random text |
| `GOOGLE_CLIENT_ID` | the Google Client ID |

Redeploy after adding them.

### 4. Finish setup (one click)

Sign in at `godshootsprime.com/admin.html` → Site text & settings → **Storage & sign-in → Finish setup**. This lets browsers upload to and read from the portal bucket (CORS). If it asks for a master key, paste the **Master Application Key** keyID and key from Backblaze. It's used once and never saved.

### 5. Email

Everything goes to godshootsprime@gmail.com: in Formspree, use that address, paste the form endpoint into `FORM_ENDPOINT` in `index.html` (inquiries) and into "Email notifications" in the admin settings (messages, signatures, selections).
