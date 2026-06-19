import { loadEnvFiles, Logger, ConsoleTransport, Nexus } from '../../core-back/dist/index.js'
import { getDevtoolsConfig, projectRoot } from './config.js'
import { createRedisService } from './redis-service.js'
import { createUserService } from './user-service.js'
import { createDatabaseService } from './database-service.js'
import { createServiceUnenrollService } from './service-unenroll-service.js'
import { createDefaultAvatarService } from './default-avatar-service.js'
import { DevtoolsTui } from './tui.js'

loadEnvFiles({ cwd: projectRoot })

const config = getDevtoolsConfig()

const logger = new Logger({
	context: config.appID,
})

logger.addTransport(
	new ConsoleTransport({
		loglevel:
			config.logLevel === 'low' || config.logLevel === 'high'
				? config.logLevel
				: 'medium',
		startupScreenBehavior: 'preserve',
	})
)

async function main() {
	const nexus = new Nexus(logger, config.nexus)
	await nexus.connect()

	const redisService = await createRedisService()
	const userService = await createUserService(config)
	const databaseService = await createDatabaseService(config)
	const serviceUnenrollService = await createServiceUnenrollService(config)
	const defaultAvatarService = await createDefaultAvatarService(config)

	const tui = new DevtoolsTui({
		connection: {
			appID: config.appID,
			hostname: config.nexus.hostname,
			port: config.nexus.port,
		},
		redisService,
		userService,
		databaseService,
		serviceUnenrollService,
		defaultAvatarService,
	})

	let closing = false

	const close = () => {
		if (closing) return
		closing = true

		Promise.allSettled([redisService.close(), databaseService.close()])
			.finally(() => {
				tui.close()
				process.exit(0)
			})
	}

	process.on('SIGINT', close)
	process.on('SIGTERM', close)

	try {
		await tui.run()
	} finally {
		await Promise.allSettled([redisService.close(), databaseService.close()])
		tui.close()
		process.off('SIGINT', close)
		process.off('SIGTERM', close)
	}
}

main().catch((error) => {
	const message = error instanceof Error ? error.stack ?? error.message : String(error)
	console.error(message)
	process.exit(1)
})
