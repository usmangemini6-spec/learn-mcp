-- Step 07, prompt 6: which company's SSO started this browser session, if any.
-- Such a session can only connect to, and manage, that one company.
alter table "session" add column "ssoOrganizationId" text;
