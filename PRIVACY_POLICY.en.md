Hackers' Pub Privacy Policy
===========================

*Last updated: December 6, 2026*


1\. Introduction
----------------

Hackers' Pub is an invite-only social network for software engineers and
technology enthusiasts, built on the [ActivityPub] federated protocol. This
privacy policy explains what personal data we collect, how we use it, and your
rights regarding your data.

[ActivityPub]: https://www.w3.org/TR/activitypub/


2\. Information We Collect
--------------------------

### Account Information

When you create an account, we collect:

 -  **Username**: your unique handle on Hackers' Pub
 -  **Display name** (optional)
 -  **Biography** (optional)
 -  **Profile picture (avatar)** (optional)
 -  **Header image** (optional)
 -  **Language preferences**
 -  **Email address**: required for sign-in; you may optionally make it visible
    on your public profile

### Authentication

 -  **Passkeys**: We store the public key material of your [WebAuthn]
    credentials, along with device type, backup status, and transports. Your
    private keys never leave your device and are never transmitted to or stored
    on our servers.
 -  **Sign-in tokens**: Temporary one-time verification codes used during the
    sign-in process, which expire automatically after 12 hours.

[WebAuthn]: https://www.w3.org/TR/webauthn/

### Session Data

Each time you sign in, we record:

 -  **IP address**
 -  **Browser or application name (user agent)**
 -  **Session creation timestamp**

Sessions expire automatically after 24 hours. We keep the IP address in each
sign-in session record only for that period.

### Diagnostics and error reporting

When diagnostic reporting is enabled in a release of the iOS app, the app sends
error and crash reports to [Sentry], a third-party diagnostics service. The app
also sends 10% of performance traces, which record how long app operations
take. Diagnostic events can include device details and app details such as the
Git commit used to build the app. The iOS app leaves Sentry's automatic
collection of personally identifiable information disabled and does not attach
your Hackers' Pub account to these events.

The iOS app also sends a Session Replay for 10% of sessions in
which an error occurs. A replay records what happened on the app screen,
including interactions such as taps and swipes. The app uses Sentry's default
masking for text and images. Session Replay is disabled when the iOS app runs
on a Mac.

The web app and our servers send error reports when Sentry is enabled for
them. Our API, federation server, and background worker also send application
logs and use a 100% sampling rate for performance traces. Web and server
diagnostics can include IP addresses and request details. Web app reports can
include the signed-in account ID and username. GraphQL diagnostics can include
the GraphQL operation and, for signed-in requests, the account ID, username,
and verified email address if the account has one. Server traces for AI
features can include what we send to the model, such as article text, report
reasons, and image links, as well as what the model returns, such as generated
summaries.

[Sentry]: https://sentry.io/

### Content You Post

 -  **Posts**: Notes and articles you publish, including their content,
    visibility level (public, unlisted, followers-only, or direct), and
    timestamps.
 -  **Media attachments**: Images and other media you attach to posts, including
    any alt text you provide.
 -  **Edit history**: Revisions to articles you have edited.
 -  **Reactions and poll votes**: Your emoji reactions to posts and your votes
    on polls.

### Social Connections

 -  **Following and follower relationships**
 -  **Blocked accounts**
 -  **Pinned posts**
 -  **Mentions** in posts

### External Profile Links

Links to external services (such as GitHub, Mastodon, or personal websites)
that you choose to add to your profile, along with their cryptographic
verification status.

### Push Notifications

If you enable push notifications, we store the push target needed to deliver
notifications to your device or browser.  This may include an APNS device token,
an FCM device token, or a browser Web Push endpoint and its subscription keys.
Depending on your notification preview preference, push notification payloads
may include short excerpts from posts.

### Invitation Data

We record which account invited you to Hackers' Pub, and we track the
invitation links you create and how many times they have been used.

### Article Analytics

When article view analytics are enabled, we collect them only for articles
authored on this instance, not articles received from remote servers.  When a
local article remains visible in a focused browser for at least two seconds, we
count a read.  Reads by the signed-in author, other signed-in accounts allowed
to edit the article, and identifiable bots are excluded.  For each counted
read, we collect:

 -  **Article and date**: the article's stable identifier and the UTC date
 -  **Displayed language**: including whether it is the original or a
    translation
 -  **Referrer**: a broad category and, for other external websites, only the
    normalized hostname.  We never collect the referrer's path or query.
 -  **Deduplication token**: a random, per-article browser token used to avoid
    counting the same browser again for 30 minutes.  The server stores only its
    SHA-256 hash and does not derive it from an IP address or browser
    fingerprint.

For a public article's initial ActivityPub delivery, we also record its
publication time, the number of accepted remote followers at publication, and
the delivery channel and outcome for each remote server.  Direct and relay
deliveries are recorded separately.  A delivery attempt is marked accepted
when it completes without a recorded error.  This does not measure remote
impressions, views, or readership.  Remote server hostnames are stored only as
SHA-256 hashes.  Article analytics are shown only to the personal author,
accepted members of the authoring organization, or moderators.
Displayed-language groups with fewer than three views are combined.  Only the
top 10 external hostnames with at least three views are shown.  After 100
distinct external hostnames for one article in one day, additional hostnames
are stored only in a combined group.


3\. How We Use Your Information
-------------------------------

We use the collected information to:

 -  Provide, operate, and improve Hackers' Pub
 -  Investigate crashes, errors, and performance problems
 -  Federate your public content with other ActivityPub-compatible servers (the
    Fediverse)
 -  Send email and in-app notifications about interactions with your posts and
    account
 -  Deliver push notifications to your devices (if enabled)
 -  Provide private, aggregated analytics to article authors
 -  Detect and prevent abuse, spam, and ban evasion
 -  Respond to your support and privacy requests


4\. Information Sharing and Federation
--------------------------------------

### ActivityPub Federation

Hackers' Pub is part of the Fediverse, a network of federated social servers.
Your **public** and **unlisted** posts, profile information, and social graph
(following/follower lists) are shared with other servers in the Fediverse as
part of normal operation. Once content has been federated to another server,
it is beyond our control and subject to the privacy policies of those servers.

**Followers-only** and **direct** posts are delivered only to their intended
recipients, but they are transmitted to the servers those recipients are on.

### No Sale of Data

We do not sell, trade, or rent your personal information to third parties.

### Diagnostic service provider

Sentry processes the diagnostic data described in section 2 on our behalf so
we can investigate crashes, errors, and performance problems. Sentry stores
this data in the United States. We do not use Sentry for advertising or
tracking.

### Third-Party Applications

If you authorize third-party applications via OAuth, they receive access only to
the specific data you explicitly grant permission for. They never receive your
passkeys or email address through this mechanism.


5\. Data Retention
------------------

| Data                                           | Retained for                                               |
| ---------------------------------------------- | ---------------------------------------------------------- |
| Sessions (IP address, user agent)              | 24 hours (automatic expiry)                                |
| Sign-in tokens                                 | 12 hours (automatic expiry)                                |
| Logs on our servers                            | No more than 90 days                                       |
| Sentry error and crash reports, Session Replay | 90 days                                                    |
| Sentry performance traces and logs             | 30 days                                                    |
| Account data and posts                         | Until you delete them or your account                      |
| Push notification targets                      | Until you revoke push notifications or delete your account |
| Article view token hashes                      | Expire after 30 minutes; expired rows are deleted daily    |
| Aggregated article analytics                   | Until you delete the article or your account               |


6\. Data Security
-----------------

We protect your data using:

 -  **HTTPS/TLS encryption** for all data in transit between your browser and
    our servers
 -  **Passkey-based authentication**: your credentials (private keys) never
    leave your device in any form


7\. Your Rights
---------------

You have the right to:

 -  **Access**: Request a copy of the personal data we hold about you
 -  **Deletion**: Delete individual posts, or permanently delete your entire
    account and all associated data
 -  **Correction**: Update your profile information at any time through your
    account settings
 -  **Portability**: Export your posts and account data via your account
    settings
 -  **Objection**: Contact us to raise concerns about how we process your data


8\. Cookies and Local Storage
-----------------------------

We use session cookies solely to keep you signed in to Hackers' Pub. These
cookies are strictly necessary for the service to function and are not used for
advertising or cross-site tracking.

For article view deduplication, we store a random per-article token and its
30-minute expiration time in your browser's local storage.  It is not used for
advertising or cross-site tracking.  An expired token is ignored and removed
the next time this local storage record is updated.


9\. Children's Privacy
----------------------

Hackers' Pub is not intended for children under 13 years of age (or under 16
in the EU/EEA). We do not knowingly collect personal information from children.
If you believe a child has provided us with personal data, please contact us and
we will delete it.


10\. Contact
------------

For privacy-related questions or requests, please contact us at:

**[privacy@hackers.pub](mailto:privacy@hackers.pub)**

Or reach out to the site administrator at [@hongminhee@hackers.pub].

[@hongminhee@hackers.pub]: https://hackers.pub/@hongminhee
