import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const sourceDir = dirname(fileURLToPath(import.meta.url))
export const projectRoot = resolve(sourceDir, '..')
export const lumicloudRoot = resolve(projectRoot, '..')

function getStringEnv(name, fallback) {
	const value = process.env[name]?.trim()
	return value ? value : fallback
}

function getIntegerEnv(name, fallback) {
	const value = process.env[name]?.trim()
	if (!value) return fallback

	const parsed = Number.parseInt(value, 10)
	return Number.isInteger(parsed) ? parsed : fallback
}

function getBooleanEnv(name, fallback) {
	const value = process.env[name]?.trim().toLowerCase()
	if (!value) return fallback

	if (['1', 'true', 'yes', 'on'].includes(value)) return true
	if (['0', 'false', 'no', 'off'].includes(value)) return false
	return fallback
}

export function getDevtoolsConfig() {
	const root = getStringEnv('LUMICLOUD_ROOT', lumicloudRoot)

	return {
		appID: getStringEnv('LC_DEVTOOLS_APP_ID', 'devtools'),
		appName: getStringEnv('LC_DEVTOOLS_APP_NAME', 'Devtools'),
		lumicloudRoot: root,
		authServiceID: getStringEnv('LC_DEVTOOLS_AUTH_SERVICE_ID', 'auth'),
		authBackRoot: getStringEnv(
			'LC_DEVTOOLS_AUTH_BACK_ROOT',
			resolve(root, 'auth-back')
		),
		authEnvFile: getStringEnv('LC_DEVTOOLS_AUTH_ENV_FILE', ''),
		nexusBackRoot: getStringEnv('LC_DEVTOOLS_NEXUS_BACK_ROOT', resolve(root, 'nexus-back')),
		logLevel: getStringEnv('DEVTOOLS_LOG_LEVEL', 'medium'),
		nexus: {
			appID: getStringEnv('LC_DEVTOOLS_APP_ID', 'devtools'),
			appName: getStringEnv('LC_DEVTOOLS_APP_NAME', 'Devtools'),
			bootstrapTokenPath: getStringEnv(
				'NEXUS_BOOTSTRAP_TOKEN_PATH',
				resolve(root, '.bootstrap-token')
			),
			certsDir: getStringEnv('NEXUS_CERTS_DIR', resolve(projectRoot, '.certs')),
			hostname: getStringEnv('NEXUS_HOSTNAME', 'localhost'),
			port: getIntegerEnv('NEXUS_PORT', 4433),
			enrollPort: getIntegerEnv('NEXUS_ENROLL_PORT', 4434),
			allowInsecureEnrollment: getBooleanEnv(
				'NEXUS_ALLOW_INSECURE_ENROLLMENT',
				true
			),
		},
	}
}
