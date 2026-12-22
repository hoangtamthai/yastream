<p align="center">
  <img alt="yastream logo" width=256 height=256 src="https://raw.githubusercontent.com/hoangtamthai/yastream/refs/heads/main/public/img/yas.png"></img>
</p>

# yastream

Yet Another Stream.

A stremio addon to stream asian dramas, series and movies from multiple providers.
Powered by [TMDB](https://themoviedb.org), [TVDB](https://www.thetvdb.com) for metadata.

# How to use

There are multiple way to start using this addon.
The default config is catalog and stream from one provider.

## Directly from the website

1. Visit [https://yastream.tamthai.de](https://yastream.tamthai.de)
   (or [https://yastream-dev.tamthai.de](https://yastream-dev.tamthai.de) for the nightly version).
2. Configure catalog and stream providers.
3. Install with your preferred method.

## Search from stremio addon

1. In stremio -> addon.
2. Select Community Addons and search for 'yastream' or 'asian'.
3. Install with default config or configure to add or remove providers.

# Self-host / Development

## Self-host

To run this addon you can run the stable version (latest) with the docker-compose.yaml file provided:

```yaml
services:
  yastream:
    image: tamthai/yastream:latest # "dev" for nightly build
    container_name: yastream
    ports:
      - 55913:55913
    environment: # more info in .env.example
      - TMDB_API_KEY=your-tmdb-api-key
    restart: unless-stopped
```

Or with docker run:

```sh
docker run -d \
  --name yastream \
  -p 55913:55913 \
  --env-file .env \
  --volume ./data:/app/data \
  --restart unless-stopped \
  tamthai/yastream:latest
```

Set `TMDB_API_KEY` to a TMDB read access token. Set `TVDB_API_KEY` to enable the TVDB fallback.
See the [example environment file](.env.example) for defaults and the [performance guide](docs/performance.md) for catalog caching, provider limits and metrics.

## Development

To help with adding more providers, you can directly contact me.

### GitHub Actions runners

The [CI workflow](.github/workflows/docker-publish.yml) uses GitHub-hosted runners by default. [Jog Personal](https://usejog.com/legal/) supports private repositories only. Public repositories on personal accounts and pull requests from forks stay on GitHub.

For an eligible repository, [set up Jog](https://usejog.com/docs/) and confirm it can accept jobs before setting the Actions repository variable `JOG_ENABLED` to `true`. This moves trusted same-repository PR checks and push builds, including deployment steps, to `jog` for private repositories or `jog-4vcpu` for public organization repositories. Keep [automatic Docker layer caching](https://usejog.com/docs/runners/#docker-builds) enabled on Jog.

Remove `JOG_ENABLED` or set it to `false` to use GitHub-hosted runners for new runs. GitHub does not reroute a job already queued for Jog.

### Start the source

Install the dependencies

```sh
pnpm i
```

Start the development server (no hot reload)

```sh
pnpm dev
```

Build to deploy as a standalone server

```sh
pnpm build
```

Run the standalone server

```sh
pnpm start
```

# Support

If you find this addon useful, you can help by:

- Star the project or [star the addon](https://stremio-addons.net/addons/yastream)
- Submitting useful feedback, bugs or feature suggestions
- Supporting through Ko-fi

# Inspiration

- [udb](https://github.com/Prudhvi-pln/udb)
- [kiss-dl](https://github.com/debakarr/kisskh-dl)
- [webstremr](https://github.com/webstreamr/webstreamr)
