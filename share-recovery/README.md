# Muds Share Recovery website

A separate website for share recovery enquiries. It lives in this folder and is
deployed as its own Vercel project.

## Vercel project setup (one time)

1. Vercel → Add New → Project → import `MudsClaude123/MudsWebsite`.
2. Root Directory: `share-recovery`. Framework Preset: Other.
3. No environment variables are needed: enquiries are forwarded to the main
   website's API, which holds the Apps Script URL and secret.
4. Deploy. Every push to `main` then redeploys both websites.

## Enquiries

The form posts to `/api/enquiry` (this folder's `api/enquiry.js`), which forwards
server-to-server to https://mudswebsite.vercel.app/api/enquiry, which saves it
through the Google Apps Script. Rows land in the "Website"
spreadsheet, Enquiries tab, with:

- Service: `Recovery of Shares`
- Query: `Company: … | Shareholder: … | Details: …`
- Source: `Share Recovery website - Free case review` or `- Enquiry popup`
