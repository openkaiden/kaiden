# vLLM Semantic Router Extension

This extension runs [vLLM Semantic Router](https://github.com/vllm-project/semantic-router) instances in containers and registers each one in Kaiden as an OpenAI-compatible inference connection. A semantic router receives chat requests and routes each one to the backend model that best matches it, based on the routing signals and decisions of its configuration.

## Requirements

- The **Container** extension (`kaiden.container`), which this extension depends on.
- A running container engine (Podman or Docker). Semantic routers can only be created while at least one engine is available.

## Features

- **Semantic router connection factory**: creates vLLM semantic routers from the **Add Semantic Router** page.
- **Container-based**: each router runs as a single vLLM Semantic Router container, in standalone mode: the router serves the OpenAI-compatible API itself and proxies the requests to the backend models.
- **OpenAI-compatible endpoint**: each router is registered as an inference connection reachable on `http://<listener address>:<listener port>/v1` (`localhost` for `127.0.0.1` or `0.0.0.0`).
- **Lifecycle management**: start, stop and delete routers from Kaiden.
- **Discovery**: routers created earlier are found again when Kaiden starts or when a container engine becomes available.

## Usage

1. Open the **Add Semantic Router** page in Kaiden.
2. Go through the steps: **Basic setup** (name, listener, timeout), **Backend models** and **Signals & decisions**.
3. On creation, the extension:
   - Validates the router name and the generated configuration (see [Configuration rules](#configuration-rules)).
   - Creates a folder named after the router in the extension storage and writes the router configuration, `config.yaml`, in it (see [Configuration passed to the router](#configuration-passed-to-the-router)).
   - Pulls the `ghcr.io/vllm-project/semantic-router/vllm-sr:v0.5.0` image if it is not already available, reporting progress.
   - Creates the router container (stopped) and registers the inference connection.
4. Start the connection. It reports **starting** until the router is ready, then **started**.

## How it works

The router container runs vLLM Semantic Router in standalone mode (`VLLM_SR_GATEWAY=standalone`): the router serves the OpenAI-compatible API on its listener, answers `/health` and `/ready` there, and proxies each request to the backend model it selects.

| Container port | Purpose                                           | Published on the host                 |
| -------------- | ------------------------------------------------- | ------------------------------------- |
| `8899`         | Router listener (OpenAI-compatible API, `/ready`) | Yes, on the listener address and port |

The listener of the **Basic setup** step decides how the router is reached:

- **Address**: the host address the router is published on. The default, `127.0.0.1`, keeps the router reachable from this machine only; `0.0.0.0` makes it reachable from the network.
- **Port**: the host port of the router. It must be free when the router is created. A port of `0` or less picks a free port.
- **Timeout**: passed to the router, which bounds reading a request and how long an idle connection stays open.

### Configuration passed to the router

Kaiden passes the configuration of the router created in Kaiden: its listener, keyword groups, decisions and default model, where each model reference is resolved to the model id, the endpoint of its connection and its API token. The extension writes from it the vLLM Semantic Router configuration (schema v0.5) in `config.yaml`:

- **Listener**: served on every container address and on port `8899`, the port published on the listener address and port above, with the listener timeout.
- **Models**: each distinct model (model id and endpoint) is a model of the router, named after its model id (with a suffix when several endpoints serve the same model id), with its API token. An endpoint on `localhost` or `127.0.0.1` is reached through `host.docker.internal`; Podman and Docker Desktop define this name, other engines may need it to be configured.
- **Routing**: the keyword groups and decisions form the `default` recipe, which serves requests for the `Semantic Router <name>` model of the inference connection. The default model is the router default model.
- **Replay**: the router keeps a record of its routing decisions in memory (`router_replay` plugin).

### Starting, stopping and deleting

- **Start**: starts the router container, then polls the listener `/ready` endpoint every 10 seconds for up to 2 minutes. The connection becomes **started** once it answers `200`. If the container fails to start or the router is not ready in time, the container is stopped again.
- **Stop**: stops the router container. The connection is always marked stopped; an error is reported afterwards.
- **Delete**: stops and removes the router container and the router folder, and unregisters the connection. If the container cannot be removed, the router is kept and the error is reported.

Changes made outside of Kaiden are followed: if the router container is stopped, started, removed or crashes, the connection status is updated or the connection is unregistered.

### Platforms

- **SELinux**: the configuration file is bind-mounted read-only with the `:Z` option, so that an SELinux enforcing host (for example Fedora with Podman) lets the container read it. The option has no effect elsewhere.

## Configuration rules

A router is rejected before anything is created when:

- **Name**: it is empty, longer than 255 characters, contains `< > : " / \ | ? *` or control characters, ends with a dot or a space, or is a reserved Windows name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`). The name is used as a folder name and as the connection id.
- **Existing router**: a router with the same name already exists.
- **Configuration**: it is not valid YAML or not the configuration Kaiden passes (see [Configuration passed to the router](#configuration-passed-to-the-router)).
- **Listener**: there is not exactly one listener, its address is not an IP address, its port is outside `1024`-`65535` (or already in use), or its timeout is not a positive number of seconds.
- **Models**: the endpoint of a model is not an `http` or `https` URL.

## Known limitations

- If the container of a router is removed outside of Kaiden, its folder stays in the extension storage and a router with the same name cannot be created until the folder is removed.

## Development

From the extension folder:

```bash
pnpm run build   # build the extension
pnpm test        # run the unit tests with coverage
pnpm run watch   # rebuild on changes
```

## License

Apache-2.0
