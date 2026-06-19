import { access, readdir, readFile, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'

const SERVICE_DIR_PATTERN = /^.+-(front|back)$/
const ENV_FILES = ['.env', '.env.local']
const LOCAL_CERT_DIRS = ['.certs', 'certs', '.nexus/certs']

const CERT_FILE_EXTENSIONS = new Set(['.crt', '.key', '.pub', '.pem'])
const SHARED_CERT_FILE_NAMES = new Set(['nexus.crt'])

async function exists(path) {
	try {
		await access(path, constants.F_OK)
		return true
	} catch {
		return false
	}
}

function expandHome(path) {
	if (path === '~') return homedir()
	if (path.startsWith('~/')) return join(homedir(), path.slice(2))
	return path
}

function stripInlineComment(value) {
	let quote = null

	for (let index = 0; index < value.length; index += 1) {
		const char = value[index]

		if ((char === '"' || char === "'") && value[index - 1] !== '\\') {
			if (quote === char) {
				quote = null
				continue
			}

			if (!quote) {
				quote = char
				continue
			}
		}

		if (char === '#' && !quote) {
			return value.slice(0, index).trim()
		}
	}

	return value.trim()
}

function unwrapEnvValue(value) {
	const cleaned = stripInlineComment(value)

	if (
		(cleaned.startsWith('"') && cleaned.endsWith('"')) ||
		(cleaned.startsWith("'") && cleaned.endsWith("'"))
	) {
		return cleaned.slice(1, -1)
	}

	return cleaned
}

function parseEnv(text) {
	const values = new Map()

	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim()

		if (!line || line.startsWith('#')) continue

		const normalized = line.startsWith('export ') ? line.slice('export '.length).trim() : line
		const equalsIndex = normalized.indexOf('=')

		if (equalsIndex === -1) continue

		const key = normalized.slice(0, equalsIndex).trim()
		const value = unwrapEnvValue(normalized.slice(equalsIndex + 1))

		if (key) {
			values.set(key, value)
		}
	}

	return values
}

async function readServiceEnv(serviceDir) {
	const env = new Map()

	for (const file of ENV_FILES) {
		const path = join(serviceDir, file)

		try {
			const parsed = parseEnv(await readFile(path, 'utf8'))

			for (const [key, value] of parsed.entries()) {
				env.set(key, value)
			}
		} catch {}
	}

	return env
}

function resolveFromServiceDir(serviceDir, value) {
	const expanded = expandHome(value)
	return isAbsolute(expanded) ? resolve(expanded) : resolve(serviceDir, expanded)
}

function isPathInside(parent, child) {
	const childRelative = relative(parent, child)
	return childRelative === '' || (!!childRelative && !childRelative.startsWith('..') && !isAbsolute(childRelative))
}

function unique(values) {
	return Array.from(new Set(values))
}

function fileExtension(path) {
	const name = basename(path)
	const dotIndex = name.lastIndexOf('.')
	return dotIndex === -1 ? '' : name.slice(dotIndex)
}

function serviceNameFromDir(serviceDir) {
	return basename(serviceDir)
}

function serviceIdCandidates(serviceDir) {
	const dirName = serviceNameFromDir(serviceDir)
	const withoutSide = dirName.replace(/-(front|back)$/, '')

	return unique([
		dirName,
		withoutSide,
		withoutSide.replace(/-/g, '_'),
		withoutSide.replace(/_/g, '-'),
	])
}

function isLikelyServiceCertFile(path, candidates) {
	const name = basename(path)

	if (SHARED_CERT_FILE_NAMES.has(name)) {
		return true
	}

	const extension = fileExtension(name)
	if (!CERT_FILE_EXTENSIONS.has(extension)) {
		return false
	}

	const stem = name.slice(0, -extension.length)

	return candidates.includes(stem)
}

async function listFiles(path) {
	try {
		const entries = await readdir(path, { withFileTypes: true })

		return entries
			.filter((entry) => entry.isFile())
			.map((entry) => join(path, entry.name))
	} catch {
		return []
	}
}

async function getCertDirCandidates(serviceDir) {
	const env = await readServiceEnv(serviceDir)
	const candidates = []

	const envCertsDir = env.get('NEXUS_CERTS_DIR')?.trim()
	if (envCertsDir) {
		candidates.push(resolveFromServiceDir(serviceDir, envCertsDir))
	}

	for (const localDir of LOCAL_CERT_DIRS) {
		candidates.push(resolve(serviceDir, localDir))
	}

	const existing = []

	for (const candidate of unique(candidates)) {
		if (await exists(candidate)) {
			existing.push(candidate)
		}
	}

	return existing
}

async function inspectService(serviceDir) {
	const serviceName = serviceNameFromDir(serviceDir)
	const candidates = serviceIdCandidates(serviceDir)
	const certDirs = await getCertDirCandidates(serviceDir)
	const targets = []

	for (const certDir of certDirs) {
		const insideServiceDir = isPathInside(serviceDir, certDir)

		if (insideServiceDir) {
			targets.push({
				type: 'directory',
				path: certDir,
				reason: 'local cert directory',
			})
			continue
		}

		const files = await listFiles(certDir)
		const certFiles = files.filter((file) => isLikelyServiceCertFile(file, candidates))

		for (const file of certFiles) {
			targets.push({
				type: 'file',
				path: file,
				reason: `external cert file for ${serviceName}`,
			})
		}
	}

	return {
		name: serviceName,
		path: serviceDir,
		certDirs,
		targets,
	}
}

export async function createServiceUnenrollService(config) {
	const lumicloudRoot = expandHome(config.lumicloudRoot || '~/lumicloud')

	return {
		async listServices() {
			const entries = await readdir(lumicloudRoot, { withFileTypes: true })
			const serviceDirs = entries
				.filter((entry) => entry.isDirectory() && SERVICE_DIR_PATTERN.test(entry.name))
				.map((entry) => resolve(lumicloudRoot, entry.name))
				.sort((a, b) => basename(a).localeCompare(basename(b)))

			const services = []

			for (const serviceDir of serviceDirs) {
				services.push(await inspectService(serviceDir))
			}

			return services
		},

		async unenroll(service) {
			const removed = []
			const failed = []

			for (const target of service.targets) {
				try {
					await rm(target.path, {
						recursive: target.type === 'directory',
						force: true,
					})

					removed.push(target)
				} catch (error) {
					failed.push({
						...target,
						error: error instanceof Error ? error.message : String(error),
					})
				}
			}

			return {
				service,
				removed,
				failed,
			}
		},

		async unenrollMany(services) {
			const results = []

			for (const service of services) {
				results.push(await this.unenroll(service))
			}

			return results
		},
	}
}
