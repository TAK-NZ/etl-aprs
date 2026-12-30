# Changelog

All notable changes to this project will be documented in this file.

## [1.1.2] - 2026-12-29
### Fixed
- Leave `course` and `speed` out of stations that do not report them. Both were sent as 0. Newer versions of `@tak-ps/node-cot` in CloudTAK write a 0 to the CoT, so every station would have shown as stopped and heading north
### Changed
- Update dependencies: `@tak-ps/etl` 11.6.0, `eslint` 10.17.0, `typescript-eslint` 8.79.0 and `tsx` 4.23.18. `npm audit` reports 0 vulnerabilities

## [1.1.1] - 2026-11-24
### Changed
- Update `@tak-ps/etl` to `^11.4.0`. CloudTAK v14 requires ETLs to be on ETL-Base v11 or higher. v11 publishes Output schemas as named schemas, so this task needed no change for that, and the release also works with CloudTAK v13
- Update the other dependencies within their existing ranges, which clears the `npm audit --production` findings that the deploy workflow checks
## [1.1.0] - 2026-10-07
### Added
- capabilities.json manifest (validated against StaticCapabilitiesSchema from @tak-ps/etl) declaring the feature:submit permission, a 360 second compute timeout and a default schedule of rate(6 minutes)
- CI embeds capabilities.json as the com.cloudtak.capabilities OCI annotation using docker buildx; the CloudFormation-export ECR lookup is unchanged
- GitHub Actions workflows etl-deploy.yml and lint.yml
- Basic node:test suite (run with tsx) wired into npm test
- Declare @eslint/js as a devDependency
### Changed
- Update @tak-ps/etl from 9.22.0 to 10.x
- Use Task.init() in the local and Lambda handler entry points
- Require Node 24 in CI, package.json engines and the Dockerfile base image
- Update dependencies including TypeScript 6 and ESLint 10, and move tsconfig.json to bundler module resolution
- Resolve npm audit advisories (49 to 0)
- Lint now covers the test directory

## [1.0.0] - 2024-01-XX

### Added
- Initial implementation of APRS ETL for TAK
- Basic APRS frame parsing
- Integration with APRS-IS servers
- Configurable filters and parameters
- Support for position reports and comments
- TAK-compatible CoT output format
- Add a .dockerignore so .git, .github, node_modules, dist, test, docs, .agents, .env*, and markdown files are kept out of the image build context
