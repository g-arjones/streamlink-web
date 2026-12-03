"""CLI entrypoint for running streamlink-web with uvicorn."""

import uvicorn

from streamlink_web.config import load_config
from streamlink_web.main import create_app
from streamlink_web.routes.api import get_lan_urls


def _format_local_url(host: str, port: int) -> str:
    local_host = "127.0.0.1" if host in {"0.0.0.0", "::", ""} else host
    if ":" in local_host and not local_host.startswith("["):
        local_host = f"[{local_host}]"
    return f"http://{local_host}:{port}"


def main() -> None:
    """Load startup config, print Local and TV/LAN URLs, and launch uvicorn."""
    config = load_config()
    app = create_app(config=config)

    print(f"Local URL:    {_format_local_url(config.host, config.port)}")
    lan_urls = get_lan_urls(config.port, config.host)
    if lan_urls:
        for url in lan_urls:
            print(f"TV / LAN URL: {url}")
    else:
        print("TV / LAN URL: (none detected)")

    uvicorn.run(
        app,
        host=config.host,
        port=config.port,
        timeout_keep_alive=30,
        timeout_graceful_shutdown=3,
    )


if __name__ == "__main__":
    main()
