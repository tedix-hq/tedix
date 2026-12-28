---
sidebar:
  order: 110
title: "Sites"
topic: "Platform"
resource_type: guide
description: "Add websites and documentation sites, review Google Search Console data, and check agent readiness."
summary: "Organization members' guide to Sites, Search Console, sitemaps, URL indexing and Agent readiness"
read_when:
  - Adding or opening a site in Tedix
  - Connecting a site to Google Search Console
  - Checking sitemap, indexing or agent-readiness information
visibility: public
---

# Sites

**Sites** gives organization members one place to find websites and
documentation sites, open their details, and check search and agent-readiness
signals. Open **Sites** in Tedix OS to see the list. Use **Search by site or
domain** to filter it, then select a site to open its details.

Some actions require the organization's `settings:manage` permission. If you
don't see **New site** or can't connect Search Console, ask an organization
settings manager.

## Add a site

1. On **Sites**, select **New site**.
2. Choose **Website** or **Documentation**.

For a **Website**, enter a name and a slug made of lowercase letters, numbers,
and single hyphens. Choose a starter template (**Starter**, **Blog**,
**Portfolio**, **Marketing**, or **Tedix**), then select **New site**. Tedix
creates the site and its authoring tools. The site is not ready for authoring
until its theme is deployed.

For **Documentation**:

1. Connect GitHub if needed by selecting **Connect GitHub** in the form.
2. Choose a repository and the folder containing the documentation. The folder
   starts as `docs`.
3. Under **Readers**, choose **People in the org** or **Anyone**.
4. Select **Create**. Tedix builds and publishes the documentation site.

For more about documentation builds and who can read a Docs site, see
[Documentation sites](./docs-sites.md).

The list shows each site's name, address and status. Documentation sites have a
**Docs** badge. Select a row to open the site's **Overview**, **Versions**,
**Domain**, and **Agent readiness** tabs. Other tabs depend on the kind of site
and which tools are set up for it.

## Connect Search Console

The **Search** tab appears when the site has an authoring app. A settings
manager can verify the site with Google Search Console:

1. Open the site and select **Search**.
2. Choose **Meta tag** for a URL-prefix property, or **DNS TXT record** for a
   domain property.
3. Select **Show verification token** and copy the displayed tag or record.
4. Add the tag to the `<head>` of the site's live home page, or add the TXT
   record at the domain's DNS provider.
5. After the change is live, return to Tedix and select **Verify**.

If Google cannot find the token yet, check that the exact tag or record is
published and try **Verify** again. The tag must remain on the site or the DNS
record must remain in place for Google to keep confirming ownership. For more
about verification, see Google's [Search Console ownership guide](https://support.google.com/webmasters/answer/9008080).

After verification, the panel shows Search Console data for the **last 28
days**:

- **Clicks**: clicks from Google Search to the site.
- **Impressions**: times the site appeared in Google Search results.
- **CTR**: clicks divided by impressions.
- **Average position**: the average position in search results for the data
  shown.

If the panel says there were no searches in the period, it has no search
analytics rows to display. Search Console data can take time to appear.

## Read sitemaps and check a URL

The **Sitemaps** panel lists sitemaps Google Search Console knows about for the
verified property. Each row shows its path, when it was submitted (or **Not
submitted yet**), whether processing is pending, and its error and warning
counts. If no sitemaps are listed, submit one after verifying the site.

The sitemap field starts with `https://<site-address>/sitemap-index.xml`. Check
that this address matches your site's actual sitemap, change it if needed, then
select **Submit**. A submission asks Google to process the sitemap; it does not
guarantee that Google can fetch it or will index every URL in it. See Google's
[Sitemaps report guide](https://support.google.com/webmasters/answer/7451001).

Under **Check a URL**, enter the full address of a page on the site and select
**Check**. Tedix displays the Search Console URL Inspection result:

- **Verdict**: Google's reported indexing verdict.
- **Coverage**: the reported indexing state or reason.
- **Last crawl**: when Google last crawled the page, or **Never** if no crawl
  time is available.

This panel reports the inspection data returned by Google; it does not run a
live URL test or request indexing. A recorded verdict or sitemap submission
doesn't guarantee a page will appear in search results. For Google's
explanation of inspection results and live tests, see the
[URL Inspection guide](https://support.google.com/webmasters/answer/9012289).

## Check Agent readiness

Open **Agent readiness** and select **Run scan**. The scan fetches the site's
public hostname and reports **Pass**, **Fail**, or **Not applicable** for each
check. It checks whether:

- `robots.txt` and a sitemap can be reached;
- the home page advertises discovery links and returns Markdown when requested;
- `robots.txt` includes explicit AI-crawler rules or Content Signals; and
- agent-related discovery addresses, such as an API catalog, agent card, or
  `auth.md`, can be reached.

The summary counts the passing, failing, and not-applicable checks. Select
**Show evidence** next to a check to see its request and a short response
sample. Select **Scan again** to refresh the results.

The separate **Brand mention** check uses a live AI model to ask category
questions and checks whether the site's name appears in the answers. Select
**Check brand mention** to run it. The panel shows the share of queries that
mentioned the name, the model used, and the individual answers. This measures
brand mentions in those answers, not citations or links to the site's domain;
the results are not saved as a history.

## Ask the chat to do it

In a workspace only you can open, the workspace agent can list your sites,
read Search Console data and sitemaps, check a URL, run the agent readiness
scan, and build and preview documentation. It acts with your own access.

Publishing or rolling back documentation, committing a documentation change,
adding or removing a domain, creating a website, submitting a sitemap, and
removing a content source always wait for your answer on a card.

To change the text of a website's pages, ask a tedi that has the site's
authoring app, or open the site's editor. Connecting GitHub or Google and
changing DNS records at your provider are steps you do yourself.
