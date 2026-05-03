This project is almost entirely ai generated 🤖. this is just for testing and should by no means be treated as secure.

# lumiCloud Devtools

Small terminal tools for lumiCloud development.

## What It Does

On startup the tool:

- loads `.env*` files from `devtools/`
- enrolls with Nexus as `devtools`
- stores its own certs under `devtools/.certs`
- opens a minimal terminal menu

The first implemented action is `Create User`.

`Create User` authenticates the tool with Nexus as `devtools`, but writes to the auth service database so it creates real auth users instead of rows in the `devtools` service database.

There is also a `Clear Create Sessions` action for deleting `create:session:*` keys from Redis during register-flow testing.

## Run

```bash
cd /home/eclypse/lumicloud/devtools
npm start
```

## Useful Environment Variables

- `LUMICLOUD_ROOT`
- `LC_DEVTOOLS_APP_ID`
- `LC_DEVTOOLS_APP_NAME`
- `NEXUS_HOSTNAME`
- `NEXUS_PORT`
- `NEXUS_ENROLL_PORT`
- `NEXUS_BOOTSTRAP_TOKEN_PATH`
- `NEXUS_CERTS_DIR`
- `NEXUS_ALLOW_INSECURE_ENROLLMENT`
- `DEVTOOLS_LOG_LEVEL`
- `LC_DEVTOOLS_AUTH_SERVICE_ID`
- `LC_DEVTOOLS_NEXUS_BACK_ROOT`

Defaults assume the main repo lives at `/home/eclypse/lumicloud`.

## Notes

`Create User` inserts the required auth/media records directly through Nexus DB access and creates a placeholder avatar media/reference record so the auth user schema is satisfied.
