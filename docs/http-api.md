# Calling the HTTP API from your own program

Everything the browser app does to a ledger goes through `/api/v1`, and a
program you write can call it too. It signs in the way an agent does, with the
same OAuth server, the same consent screen and the same three scopes, so a
script, a scheduled job or another application can read your books or write in
them, and be cut off in Settings.

[MCP](mcp.md) is the better choice for an assistant, which reads the tools'
descriptions. This is for code.

## Sign a program in

Once, by hand, with `curl` and `openssl`. Start with the address of your copy,
and register the program:

```sh
SITE=https://simple-balance.example.com

curl -s "$SITE/api/auth/mcp/register" -H 'Content-Type: application/json' \
  -d '{"client_name": "My script", "redirect_uris": ["http://127.0.0.1:8976/"]}'
```

Keep the `client_id` it answers with. Then make the address to approve it at,
naming the scopes it needs:

```sh
CLIENT_ID=paste-it-here
VERIFIER=$(openssl rand -hex 32)
CHALLENGE=$(printf %s "$VERIFIER" | openssl dgst -sha256 -binary \
  | openssl base64 | tr '+/' '-_' | tr -d '=')

echo "$SITE/api/auth/mcp/authorize?response_type=code&client_id=$CLIENT_ID\
&redirect_uri=http://127.0.0.1:8976/&scope=offline_access%20ledger:read\
&code_challenge=$CHALLENGE&code_challenge_method=S256&state=x"
```

Open it in a browser, sign in, and allow it. The browser is then sent to
`127.0.0.1:8976`, where nothing is listening, so the page fails to load. The
code is in its address, after `code=`:

```sh
CODE=paste-it-here

curl -s "$SITE/api/auth/mcp/token" -d grant_type=authorization_code \
  -d client_id="$CLIENT_ID" -d code="$CODE" \
  -d redirect_uri=http://127.0.0.1:8976/ -d code_verifier="$VERIFIER"
```

The answer has an `access_token`, good for an hour, a `refresh_token`, and
`scope`, which is what you were given. That can be less than the program asked
for, because whoever approves it chooses. A
program that signs people in for itself listens on that address, reads the code,
and sends a random `state` that it checks on the way back.

## Call it

```sh
curl -s "$SITE/api/v1/accounts" -H "Authorization: Bearer $ACCESS_TOKEN"
```

A request that changes something declares `Content-Type: application/json`,
whether or not it has a body. It needs no `Origin`. The token goes in that
header and nowhere else: one in an address is not read.

[The route list](standards/http.md#the-route-list) says which scope each route
needs, and the rest of that guide is the contract: errors, paging, versions, and
the idempotency keys that make a write safe to send twice. To see what a write
would do first, send it with `"dryRun": true` where the route takes one.

## Stay signed in

```sh
curl -s "$SITE/api/auth/mcp/token" -d grant_type=refresh_token \
  -d client_id="$CLIENT_ID" -d refresh_token="$REFRESH_TOKEN"
```

Each refresh answers with a new `refresh_token` and retires the one you sent, so
store the new one every time, and never run two copies of a program on one.
[MCP](mcp.md) says what happens to one that is used twice.

A refresh token lasts ninety days, and each refresh starts the ninety again, so a
program that runs once a month stays signed in. There is no token that needs no
refreshing yet, which leaves out a spreadsheet or a dashboard that can hold one
and cannot trade it in.

## When it is refused

| Answer | What it means |
| --- | --- |
| `401`, with `error="invalid_token"` in `WWW-Authenticate` | The token has expired or was revoked. Refresh it, or have it approved again |
| `403`, with `requiredScope` in `details` | The token works and does not hold that scope |
| `403`, saying only somebody signed in to the browser app can do this | Deleting the account, setting a password, plans and billing, and the page's own session. No token reaches these |
| `422`, naming a field or a query parameter | There is none by that name, or it was sent twice. A program is always told, so a misspelled `dryRun` is never a write |
| `500` | Something failed here. The token is as good as it was, so try again later |

Read `code` and `details` in an answer, and show `message` to a person: it is the
sentence the browser app shows, so it may say to reload a page.

A token with `ledger:stage` proposes and never decides, here as over MCP. It can
stage a file and cannot open an account while doing it, which is a `422` that
says so. A category the file names is left for whoever commits the row. It can
start a reconciliation and tick what is on the statement, and cannot finish one.

## When it is done and there is more to say

A write that changes what an account held on a day somebody had reconciled it
to, or had set its balance for, goes in like any other and answers with
`warnings`, a list of sentences saying which account and by how much. The field
is there only when there is something to say. Show them to whoever the program
works for.

## What it leaves behind

Activity marks what a program did as **Program**, beside **Agent** for the same
connection over MCP. **Settings > Connected agents** lists it with everything
else you have approved, and disconnecting it there stops it on its next request,
on both.

A page on another site cannot call the API from a browser, with a token or
without: no `Access-Control-Allow-Origin` is sent.
