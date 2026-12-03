"""Offline unit and integration tests for the bundled World Surf League Streamlink plugin."""

from __future__ import annotations

import ast
import json
from typing import Any

import pytest
import requests
from requests.adapters import BaseAdapter
from streamlink import Streamlink
from streamlink.exceptions import NoPluginError
from streamlink.stream.hls import HLSStream

from streamlink_web.config import AppConfig
from streamlink_web.streamlink_client import BUNDLED_PLUGINS_DIR, RealStreamlinkClient

PLUGIN_PATH = BUNDLED_PLUGINS_DIR / "worldsurfleague.py"

SAMPLE_MASTER_M3U8 = (
    "#EXTM3U\n"
    "#EXT-X-VERSION:3\n"
    '#EXT-X-STREAM-INF:BANDWIDTH=618764,CODECS="avc1.4d401f,mp4a.40.5",RESOLUTION=480x270\n'
    "270p.m3u8\n"
    '#EXT-X-STREAM-INF:BANDWIDTH=7358157,CODECS="avc1.640028,mp4a.40.5",RESOLUTION=1280x720\n'
    "720p.m3u8\n"
    '#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=34394,CODECS="jpeg",RESOLUTION=312x176,URI="thumb.m3u8"\n'
)

SAMPLE_MEDIA_M3U8 = (
    "#EXTM3U\n"
    "#EXT-X-VERSION:3\n"
    "#EXT-X-TARGETDURATION:6\n"
    "#EXTINF:6.0,\n"
    "seg0.ts\n"
    "#EXT-X-ENDLIST\n"
)


class StubHTTPAdapter(BaseAdapter):
    """In-memory requests adapter returning canned responses by exact URL."""

    def __init__(self, responses: dict[str, tuple[int, str, str]]) -> None:
        super().__init__()
        self._responses = responses
        self.requested_urls: list[str] = []

    def send(
        self,
        request: requests.PreparedRequest,
        stream: bool = False,
        timeout: float | tuple[float, float] | tuple[float, None] | None = None,
        verify: bool | str = True,
        cert: bytes | str | tuple[bytes | str, bytes | str] | None = None,
        proxies: dict[str, str] | None = None,
    ) -> requests.Response:
        url = request.url or ""
        self.requested_urls.append(url)
        status, body, content_type = self._responses.get(url, (404, "Not Found", "text/plain"))
        resp = requests.Response()
        resp.status_code = status
        resp.url = url
        resp.headers["Content-Type"] = content_type
        resp._content = body.encode("utf-8")
        resp.encoding = "utf-8"
        resp.request = request
        return resp

    def close(self) -> None:
        return None


def _make_session(
    responses: dict[str, tuple[int, str, str]] | None = None,
) -> tuple[Streamlink, StubHTTPAdapter]:
    session = Streamlink(plugins_builtin=True, plugins_lazy=True)
    session.plugins.load_path(BUNDLED_PLUGINS_DIR)
    adapter = StubHTTPAdapter(responses or {})
    session.http.mount("https://", adapter)
    session.http.mount("http://", adapter)
    return session, adapter


def _embed_html(config: dict[str, Any], tracking: dict[str, Any] | None = None) -> str:
    tracking_js = (
        f"window.WSL.lib.VideoTracking.init({json.dumps(tracking)});"
        if tracking is not None
        else ""
    )
    return (
        "<!DOCTYPE html><html><body>"
        "<script>"
        f"var config = {json.dumps(config)};\n"
        f"{tracking_js}\n"
        "</script>"
        "</body></html>"
    )


def test_plugin_has_no_streamlink_web_imports() -> None:
    source = PLUGIN_PATH.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(PLUGIN_PATH))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert not alias.name.startswith("streamlink_web")
        elif isinstance(node, ast.ImportFrom):
            module = node.module or ""
            assert not module.startswith("streamlink_web")


@pytest.mark.parametrize(
    ("url", "expected_matcher", "expected_content_id"),
    [
        (
            "https://www.worldsurfleague.com/posts/562658/"
            "philippines-pro-mens-final-heat-1-full-heat-replay?roundId=27105",
            "post",
            "562658",
        ),
        (
            "https://worldsurfleague.com/posts/461442/wsl_vault_ep39-2012-gold-coast",
            "post",
            "461442",
        ),
        (
            "https://www.worldsurfleague.com/videoembed?"
            "contentId=562658&providerCode=aws&providerVideoId=14b0bf8a-8c25-4def-ba64-62dc8bc6c998",
            "embed",
            None,
        ),
        (
            "https://www.worldsurfleague.com/events/2026/ct/543/philippines-pro/main",
            "event",
            None,
        ),
        ("https://www.worldsurfleague.com/", "home", None),
        ("https://worldsurfleague.com", "home", None),
    ],
)
def test_url_matchers_accept_supported_urls(
    url: str,
    expected_matcher: str,
    expected_content_id: str | None,
) -> None:
    session, _ = _make_session()
    plugin_name, plugin_cls, resolved_url = session.resolve_url_no_redirect(url)
    assert plugin_name == "worldsurfleague"
    plugin = plugin_cls(session, resolved_url)
    assert plugin.matches[expected_matcher]
    if expected_content_id is not None:
        assert plugin.match["content_id"] == expected_content_id


@pytest.mark.parametrize(
    "url",
    [
        "https://www.worldsurfleague.com/athletes/1085/gabriel-medina",
        "https://www.worldsurfleague.com/rankings/ct/men",
        "https://example.com/posts/562658/foo",
    ],
)
def test_url_matchers_reject_non_video_and_other_domains(url: str) -> None:
    session, _ = _make_session()
    with pytest.raises(NoPluginError):
        session.resolve_url_no_redirect(url)


def test_post_page_aws_vod_resolves_hls_and_metadata() -> None:
    post_url = (
        "https://www.worldsurfleague.com/posts/562658/"
        "philippines-pro-mens-final-heat-1-full-heat-replay?roundId=27105"
    )
    embed_url = (
        "https://www.worldsurfleague.com/videoembed?"
        "contentId=562658&providerCode=aws&providerVideoId=uuid-1"
    )
    publish_url = (
        "https://api.worldsurfleague.com/v1/video/publishpoint?"
        "appKey=fmproduction&providerCode=aws&providerVideoId=uuid-1"
    )
    hls_url = "https://cdn.example/master.m3u8"

    post_html = (
        "<!DOCTYPE html><html><head>"
        '<meta property="og:title" content="Fallback OG Title">'
        "</head><body>"
        '<div class="video-item-player video-item-player--is-paused" '
        'data-content-id="562658" '
        'data-provider-code="aws" '
        'data-provider-video-id="uuid-1" '
        'data-embed-url="/videoembed?contentId=562658'
        '&amp;providerCode=aws&amp;providerVideoId=uuid-1" '
        'data-video-title="Philippines Pro - Men\'s Final heat 1"></div>'
        '<script>var dl = {"event_names":"Philippines Pro","tour_codes":"MCT"};</script>'
        "</body></html>"
    )
    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "uuid-1",
            "contentId": "562658",
            "isLive": False,
            "daiQuery": "",
            "mediatailorQuery": "",
            "playerConfig": {"title": "Philippines Pro - Men's Final heat 1"},
        }
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"uuid-1": hls_url}}})

    session, adapter = _make_session(
        {
            post_url: (200, post_html, "text/html"),
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(post_url)
    plugin = plugin_cls(session, resolved)
    streams = plugin.streams()

    assert "270p" in streams
    assert "720p" in streams
    assert "best" in streams
    assert isinstance(streams["720p"], HLSStream)
    assert hls_url in adapter.requested_urls
    assert plugin.get_id() == "562658"
    assert plugin.get_author() == "World Surf League"
    assert plugin.get_title() == "Philippines Pro - Men's Final heat 1"
    assert plugin.get_category() == "Philippines Pro"


def test_post_page_category_falls_back_to_surfing_when_event_missing() -> None:
    post_url = "https://www.worldsurfleague.com/posts/461442/vault-episode"
    embed_url = (
        "https://www.worldsurfleague.com/videoembed?"
        "contentId=461442&providerCode=aws&providerVideoId=uuid-2"
    )
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=uuid-2"
    hls_url = "https://cdn.example/vault.m3u8"

    post_html = (
        "<html><body>"
        '<div class="video-item-player" data-content-id="461442" '
        'data-provider-code="aws" data-provider-video-id="uuid-2" '
        'data-embed-url="/videoembed?contentId=461442'
        '&amp;providerCode=aws&amp;providerVideoId=uuid-2" '
        'data-video-title="Vault Episode"></div>'
        "</body></html>"
    )
    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "uuid-2",
            "contentId": "461442",
            "isLive": False,
            "playerConfig": {"title": "Vault Episode"},
        }
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"uuid-2": hls_url}}})

    session, _ = _make_session(
        {
            post_url: (200, post_html, "text/html"),
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(post_url)
    plugin = plugin_cls(session, resolved)
    streams = plugin.streams()

    assert "best" in streams
    assert plugin.get_category() == "Surfing"


def test_direct_videoembed_url_resolves_and_extracts_metadata() -> None:
    embed_url = (
        "https://www.worldsurfleague.com/videoembed?"
        "contentId=562658&providerCode=aws&providerVideoId=uuid-3"
    )
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=uuid-3"
    hls_url = "https://cdn.example/direct_embed.m3u8"

    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "uuid-3",
            "contentId": "562658",
            "isLive": False,
            "playerConfig": {"title": "Direct Embed Title"},
        },
        tracking={"event_names": "Bells Beach Pro", "content_id": "562658"},
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"uuid-3": hls_url}}})

    session, _ = _make_session(
        {
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(embed_url)
    plugin = plugin_cls(session, resolved)
    streams = plugin.streams()

    assert "720p" in streams
    assert plugin.get_id() == "562658"
    assert plugin.get_author() == "World Surf League"
    assert plugin.get_title() == "Direct Embed Title"
    assert plugin.get_category() == "Bells Beach Pro"


def test_videoembed_skips_earlier_empty_or_unrelated_var_config_objects() -> None:
    embed_url = (
        "https://www.worldsurfleague.com/videoembed?"
        "contentId=562658&providerCode=aws&providerVideoId=uuid-multi"
    )
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=uuid-multi"
    hls_url = "https://cdn.example/multi.m3u8"

    embed_html = (
        "<!DOCTYPE html><html><body>"
        "<script>var config={};var other=1;</script>"
        '<script>var config={"unrelated":true};</script>'
        "<script>"
        "var config = "
        + json.dumps(
            {
                "publishPointUrl": publish_url,
                "publishPointType": "aws",
                "providerVideoId": "uuid-multi",
                "contentId": "562658",
                "isLive": False,
                "playerConfig": {"title": "Real Player Config"},
            }
        )
        + ";</script></body></html>"
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"uuid-multi": hls_url}}})

    session, _ = _make_session(
        {
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(embed_url)
    plugin = plugin_cls(session, resolved)
    streams = plugin.streams()

    assert "720p" in streams
    assert plugin.get_title() == "Real Player Config"


@pytest.mark.parametrize(
    ("dai_query", "expected_hls_url"),
    [
        (
            "foo=1&_APS_",
            "https://pubads.g.doubleclick.net/ssai/event/ASSET123/master.m3u8",
        ),
        (
            "cust_params=tour%3Dct",
            "https://pubads.g.doubleclick.net/ssai/event/ASSET123/master.m3u8?cust_params=tour%3Dct",
        ),
    ],
)
def test_aws_live_dfpkey_rewrites_to_dai_and_skips_aps_placeholder(
    dai_query: str,
    expected_hls_url: str,
) -> None:
    embed_url = "https://www.worldsurfleague.com/videoembed?providerCode=aws&providerVideoId=live-1"
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=live-1"
    raw_publish_hls = "https://cdn.example/live.m3u8?dfpkey=ASSET123"

    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "live-1",
            "contentId": "999",
            "isLive": True,
            "daiQuery": dai_query,
            "mediatailorQuery": "",
            "playerConfig": {"title": "Live Broadcast"},
        }
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"live-1": raw_publish_hls}}})

    session, adapter = _make_session(
        {
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            expected_hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(embed_url)
    streams = plugin_cls(session, resolved).streams()

    assert "720p" in streams
    assert expected_hls_url in adapter.requested_urls


@pytest.mark.parametrize(
    ("raw_hls", "mt_query", "expected_hls_url"),
    [
        (
            "https://mt.example/master.m3u8?mediatailor=1&foo=bar",
            "_APS_",
            "https://mt.example/master.m3u8?foo=bar",
        ),
        (
            "https://mt.example/master.m3u8?mediatailor=1",
            "ads.tour=ct",
            "https://mt.example/master.m3u8?ads.tour=ct",
        ),
    ],
)
def test_aws_mediatailor_strips_flag_and_handles_clean_vs_placeholder_query(
    raw_hls: str,
    mt_query: str,
    expected_hls_url: str,
) -> None:
    embed_url = "https://www.worldsurfleague.com/videoembed?providerCode=aws&providerVideoId=mt-1"
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=mt-1"

    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "mt-1",
            "isLive": True,
            "daiQuery": "",
            "mediatailorQuery": mt_query,
            "playerConfig": {"title": "MediaTailor Live"},
        }
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"mt-1": raw_hls}}})

    session, adapter = _make_session(
        {
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            expected_hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(embed_url)
    streams = plugin_cls(session, resolved).streams()

    assert "720p" in streams
    assert expected_hls_url in adapter.requested_urls


@pytest.mark.parametrize(("is_live", "expected_key"), [(True, "live"), (False, "vod")])
def test_non_variant_hls_falls_back_to_single_hls_stream(
    is_live: bool, expected_key: str
) -> None:
    embed_url = "https://www.worldsurfleague.com/videoembed?providerCode=aws&providerVideoId=sv-1"
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=sv-1"
    hls_url = "https://cdn.example/single_media.m3u8"

    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "sv-1",
            "isLive": is_live,
            "playerConfig": {"title": "Single Rendition"},
        }
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"sv-1": hls_url}}})

    session, _ = _make_session(
        {
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MEDIA_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(embed_url)
    streams = plugin_cls(session, resolved).streams()

    assert expected_key in streams
    assert isinstance(streams[expected_key], HLSStream)
    assert streams[expected_key].url == hls_url


def test_neulion_jsonp_and_direct_publishpoint_fallbacks() -> None:
    # 1. neulion JSONP callback
    nl_embed = "https://www.worldsurfleague.com/videoembed?providerCode=neulion&providerVideoId=n1"
    nl_pub = "https://nl.example/publishpoint.js"
    nl_hls = "https://cdn.example/nl.m3u8"

    nl_html = _embed_html(
        {
            "publishPointUrl": nl_pub,
            "publishPointType": "neulion",
            "providerVideoId": "n1",
            "isLive": False,
            "playerConfig": {"title": "Neulion Stream"},
        }
    )
    session_nl, _ = _make_session(
        {
            nl_embed: (200, nl_html, "text/html"),
            nl_pub: (200, f'callbackName({{"path": "{nl_hls}"}});', "application/javascript"),
            nl_hls: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )
    _name, cls_nl, res_nl = session_nl.resolve_url_no_redirect(nl_embed)
    assert "720p" in cls_nl(session_nl, res_nl).streams()

    # 2. direct string publishPointUrl
    dir_embed = "https://www.worldsurfleague.com/videoembed?providerCode=direct&providerVideoId=d1"
    dir_hls = "https://cdn.example/direct.m3u8"
    dir_html = _embed_html(
        {
            "publishPointUrl": dir_hls,
            "publishPointType": "direct",
            "providerVideoId": "d1",
            "isLive": False,
            "playerConfig": {"title": "Direct Stream"},
        }
    )
    session_dir, _ = _make_session(
        {
            dir_embed: (200, dir_html, "text/html"),
            dir_hls: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )
    _name, cls_dir, res_dir = session_dir.resolve_url_no_redirect(dir_embed)
    assert "720p" in cls_dir(session_dir, res_dir).streams()


def test_youtube_provider_and_iframe_delegation(monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. data-provider-code="youtube"
    yt_post_url = "https://www.worldsurfleague.com/posts/700001/yt-live"
    yt_post_html = (
        "<html><body>"
        '<div class="video-item-player" data-content-id="700001" '
        'data-provider-code="youtube" data-provider-video-id="dQw4w9WgXcQ" '
        'data-video-title="YT Broadcast"></div>'
        "</body></html>"
    )
    session1, _ = _make_session({yt_post_url: (200, yt_post_html, "text/html")})
    delegated_urls: list[str] = []
    sentinel = HLSStream(session1, "https://yt.example/live.m3u8")

    def fake_streams(url: str, **_kwargs: Any) -> dict[str, Any]:
        delegated_urls.append(url)
        return {"best": sentinel}

    monkeypatch.setattr(session1, "streams", fake_streams)
    _name, plugin_cls, resolved = session1.resolve_url_no_redirect(yt_post_url)
    streams = plugin_cls(session1, resolved).streams()
    assert delegated_urls == ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"]
    assert streams["best"] is sentinel

    # 2. YouTube iframe fallback on an event page without video-item-player
    event_url = "https://www.worldsurfleague.com/events/2026/ct/543/philippines-pro/main"
    event_html = (
        '<html><head><meta property="og:title" content="Live Event Stream"></head><body>'
        '<div class="video-item-player"></div>'
        '<iframe src="https://www.youtube.com/subscribe_embed?channel=wsl"></iframe>'
        '<iframe src="https://www.youtube-nocookie.com/embed/abc123XYZ09?autoplay=1"></iframe>'
        "</body></html>"
    )
    session2, _ = _make_session({event_url: (200, event_html, "text/html")})
    delegated_urls.clear()

    def selective_fake_streams(url: str, **_kwargs: Any) -> dict[str, Any]:
        delegated_urls.append(url)
        if "subscribe_embed" in url:
            raise NoPluginError
        return {"best": sentinel}

    monkeypatch.setattr(session2, "streams", selective_fake_streams)
    _name, plugin_cls2, resolved2 = session2.resolve_url_no_redirect(event_url)
    plugin2 = plugin_cls2(session2, resolved2)
    streams2 = plugin2.streams()
    assert delegated_urls == [
        "https://www.youtube.com/subscribe_embed?channel=wsl",
        "https://www.youtube.com/embed/abc123XYZ09?autoplay=1",
    ]
    assert streams2["best"] is sentinel
    assert plugin2.get_title() == "Live Event Stream"
    assert plugin2.get_category() == "Surfing"


def test_empty_html_response_returns_no_streams_without_crashing() -> None:
    event_url = "https://www.worldsurfleague.com/events/2026/ct/543/philippines-pro/main"
    session, _ = _make_session({event_url: (200, "", "text/html")})
    _name, plugin_cls, resolved = session.resolve_url_no_redirect(event_url)
    assert plugin_cls(session, resolved).streams() == {}


def test_embed_metadata_not_shadowed_by_page_fallbacks_and_empty_event_names_skipped() -> None:
    event_url = "https://www.worldsurfleague.com/events/2026/ct/543/philippines-pro/main"
    embed_url = (
        "https://www.worldsurfleague.com/videoembed?providerCode=aws&providerVideoId=uuid-meta"
    )
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=uuid-meta"
    hls_url = "https://cdn.example/meta.m3u8"

    # Outer page has generic og:title, empty data-content-id/data-video-title,
    # and an earlier empty event_names before a later populated event_names.
    event_html = (
        "<!DOCTYPE html><html><head>"
        '<meta property="og:title" content="Generic Event Page Title">'
        "</head><body>"
        '<div class="video-item-player" '
        'data-provider-code="aws" '
        'data-provider-video-id="uuid-meta" '
        'data-embed-url="/videoembed?providerCode=aws&amp;providerVideoId=uuid-meta"></div>'
        '<script>var a = {"event_names":""};</script>'
        "</body></html>"
    )
    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "uuid-meta",
            "contentId": "777888",
            "isLive": True,
            "playerConfig": {"title": "Specific Broadcast Title"},
        },
        tracking={"event_names": "Pipe Pro", "content_id": "777888"},
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"uuid-meta": hls_url}}})

    session, _ = _make_session(
        {
            event_url: (200, event_html, "text/html"),
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(event_url)
    plugin = plugin_cls(session, resolved)
    streams = plugin.streams()

    assert "720p" in streams
    assert plugin.get_id() == "777888"
    assert plugin.get_title() == "Specific Broadcast Title"
    assert plugin.get_category() == "Pipe Pro"


def test_extract_event_name_skips_earlier_empty_value() -> None:
    post_url = "https://www.worldsurfleague.com/posts/562659/sample"
    embed_url = "https://www.worldsurfleague.com/videoembed?providerCode=aws&providerVideoId=uuid-e"
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=uuid-e"
    hls_url = "https://cdn.example/e.m3u8"

    post_html = (
        "<html><body>"
        '<div class="video-item-player" data-content-id="562659" '
        'data-provider-code="aws" data-provider-video-id="uuid-e" '
        'data-embed-url="/videoembed?providerCode=aws&amp;providerVideoId=uuid-e" '
        'data-video-title="Heat 2"></div>'
        '<script>var x={"event_names":""}; var y={"event_names":"Margaret River Pro"};</script>'
        "</body></html>"
    )
    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "uuid-e",
            "isLive": False,
        }
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"uuid-e": hls_url}}})

    session, _ = _make_session(
        {
            post_url: (200, post_html, "text/html"),
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(post_url)
    plugin = plugin_cls(session, resolved)
    assert "720p" in plugin.streams()
    assert plugin.get_category() == "Margaret River Pro"


def test_offline_event_and_malformed_responses_return_no_streams() -> None:
    # 1. Offline event page (no player, no YouTube iframe)
    event_url = "https://www.worldsurfleague.com/events/2026/ct/543/philippines-pro/main"
    session1, _ = _make_session(
        {event_url: (200, "<html><body>Offline</body></html>", "text/html")}
    )
    _n, cls1, res1 = session1.resolve_url_no_redirect(event_url)
    assert cls1(session1, res1).streams() == {}

    # 2. /videoembed missing var config
    embed_url = "https://www.worldsurfleague.com/videoembed?contentId=1"
    session2, _ = _make_session(
        {embed_url: (200, "<html><body>No config</body></html>", "text/html")}
    )
    _n, cls2, res2 = session2.resolve_url_no_redirect(embed_url)
    assert cls2(session2, res2).streams() == {}

    # 3. publishpoint returning empty JSON / missing providerVideoId
    embed_url3 = "https://www.worldsurfleague.com/videoembed?providerCode=aws&providerVideoId=missing"
    pub_url3 = "https://api.worldsurfleague.com/v1/video/publishpoint?id=missing"
    embed_html3 = _embed_html(
        {
            "publishPointUrl": pub_url3,
            "publishPointType": "aws",
            "providerVideoId": "missing",
            "isLive": False,
        }
    )
    session3, _ = _make_session(
        {
            embed_url3: (200, embed_html3, "text/html"),
            pub_url3: (200, "{}", "application/json"),
        }
    )
    _n, cls3, res3 = session3.resolve_url_no_redirect(embed_url3)
    assert cls3(session3, res3).streams() == {}


def test_real_streamlink_client_discovers_bundled_wsl_plugin() -> None:
    client = RealStreamlinkClient(AppConfig())
    session = client._create_session()
    plugin_name, _plugin_cls, _resolved_url = session.resolve_url_no_redirect(
        "https://www.worldsurfleague.com/posts/562658/sample"
    )
    assert plugin_name == "worldsurfleague"


def test_homepage_follows_live_featured_event_ignoring_content_feed_vod() -> None:
    home_url = "https://www.worldsurfleague.com/"
    live_post_url = (
        "https://www.worldsurfleague.com/posts/563500/"
        "its-on-day-2-of-the-bioglan-bells-beach-longboard-classic"
    )
    embed_url = (
        "https://www.worldsurfleague.com/videoembed?"
        "contentId=563500&isLive=1&providerCode=aws&providerVideoId=360000"
    )
    publish_url = (
        "https://api.worldsurfleague.com/v1/video/publishpoint?"
        "appKey=fmproduction&providerCode=aws&providerVideoId=360000"
    )
    hls_url = "https://cdn.example/bells_live.m3u8"

    home_html = (
        "<!DOCTYPE html><html><head>"
        "<title>World Surf League - The global home of surfing</title>"
        '<meta property="og:title" content="World Surf League - The global home of surfing">'
        "</head><body>"
        '<div class="featured-event-card" data-event="481" data-event-status="live">'
        '<a class="live-intro-ctas-cta live-intro-ctas-cta--primary" '
        'href="/posts/563500/its-on-day-2-of-the-bioglan-bells-beach-longboard-classic">'
        "Watch Live</a>"
        "</div>"
        '<div class="video-item-player video-item-player--is-paused '
        'video-item-player--is-content-feed proxy-img" '
        'data-content-id="532688" data-provider-code="aws" '
        'data-provider-video-id="vod-carissa" '
        'data-embed-url="/videoembed?contentId=532688'
        '&amp;providerCode=aws&amp;providerVideoId=vod-carissa" '
        'data-video-title="Hawaii\'s Ambassador Of Aloha, Carissa Moore"></div>'
        "</body></html>"
    )
    live_post_html = (
        "<!DOCTYPE html><html><head>"
        "<title>It's ON! Day 2 of the Bioglan Bells Beach Longboard Classic"
        " | World Surf League</title>"
        "</head><body>"
        '<div class="video-item-player video-item-player--is-paused video-item-player--is-live" '
        'data-content-id="563500" data-provider-code="aws" data-provider-video-id="360000" '
        'data-embed-url="/videoembed?contentId=563500'
        '&amp;isLive=1&amp;providerCode=aws&amp;providerVideoId=360000" '
        'data-video-title=""></div>'
        '<script>var d={"event_names":"Bioglan Bells Beach Longboard Classic"};</script>'
        "</body></html>"
    )
    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "360000",
            "contentId": "563500",
            "isLive": True,
            "playerConfig": {
                "title": "It's ON! Day 2 of the Bioglan Bells Beach Longboard Classic"
            },
        }
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"360000": hls_url}}})

    session, adapter = _make_session(
        {
            home_url: (200, home_html, "text/html"),
            live_post_url: (200, live_post_html, "text/html"),
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )

    _name, plugin_cls, resolved = session.resolve_url_no_redirect(home_url)
    plugin = plugin_cls(session, resolved)
    streams = plugin.streams()

    assert "720p" in streams
    assert hls_url in adapter.requested_urls
    assert plugin.get_id() == "563500"
    assert plugin.get_title() == "It's ON! Day 2 of the Bioglan Bells Beach Longboard Classic"
    assert plugin.get_category() == "Bioglan Bells Beach Longboard Classic"


def test_homepage_falls_back_to_schedule_watch_live_and_uses_page_title_for_youtube(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    home_url = "https://www.worldsurfleague.com/"
    morro_post_url = (
        "https://www.worldsurfleague.com/posts/563885/"
        "its-on-day-1-of-the-slo-cal-open-morro-bay"
    )

    home_html = (
        "<!DOCTYPE html><html><body>"
        f'<a class="event-item" href="{morro_post_url}">'
        '<div class="event-item__status event-item__watch-live">Live</div>'
        "</a>"
        '<div class="video-item-player video-item-player--is-content-feed" '
        'data-content-id="532688" data-provider-code="aws" data-provider-video-id="vod-carissa" '
        'data-embed-url="/videoembed?contentId=532688" '
        'data-video-title="Carissa Moore"></div>'
        "</body></html>"
    )
    morro_post_html = (
        "<!DOCTYPE html><html><head>"
        "<title>It's ON! Day 1 of the SLO CAL Open Morro Bay | World Surf League</title>"
        "</head><body>"
        '<div class="video-item-player video-item-player--is-live" '
        'data-content-id="563885" data-embed-url="" '
        'data-provider-code="youtube" data-provider-video-id="6pMpOVGX00I" '
        'data-video-title=""></div>'
        '<script>var d={"event_names":"SLO CAL Open Morro Bay"};</script>'
        "</body></html>"
    )

    session, _ = _make_session(
        {
            home_url: (200, home_html, "text/html"),
            morro_post_url: (200, morro_post_html, "text/html"),
        }
    )
    delegated_urls: list[str] = []
    sentinel = HLSStream(session, "https://yt.example/morro.m3u8")

    def fake_streams(url: str, **_kwargs: Any) -> dict[str, Any]:
        delegated_urls.append(url)
        return {"best": sentinel}

    monkeypatch.setattr(session, "streams", fake_streams)
    _name, plugin_cls, resolved = session.resolve_url_no_redirect(home_url)
    plugin = plugin_cls(session, resolved)
    streams = plugin.streams()

    assert delegated_urls == ["https://www.youtube.com/watch?v=6pMpOVGX00I"]
    assert streams["best"] is sentinel
    assert plugin.get_id() == "563885"
    assert plugin.get_title() == "It's ON! Day 1 of the SLO CAL Open Morro Bay"
    assert plugin.get_category() == "SLO CAL Open Morro Bay"


def test_homepage_returns_no_streams_when_only_content_feed_vod_present() -> None:
    home_url = "https://www.worldsurfleague.com/"
    home_html = (
        "<!DOCTYPE html><html><body>"
        '<div class="featured-event-card" data-event="481" data-event-status="post">'
        '<a class="live-intro-ctas-cta live-intro-ctas-cta--secondary" '
        'href="/posts/563761/replay">Replay</a>'
        "</div>"
        '<div class="video-item-player video-item-player--is-paused '
        'video-item-player--is-content-feed" '
        'data-content-id="532688" data-provider-code="aws" data-provider-video-id="vod-carissa" '
        'data-embed-url="/videoembed?contentId=532688" '
        'data-video-title="Carissa Moore"></div>'
        "</body></html>"
    )
    session, _ = _make_session({home_url: (200, home_html, "text/html")})
    _name, plugin_cls, resolved = session.resolve_url_no_redirect(home_url)
    assert plugin_cls(session, resolved).streams() == {}


def test_live_event_main_page_follows_watch_live_cta_and_offline_replay_returns_empty() -> None:
    live_event_url = (
        "https://www.worldsurfleague.com/events/2026/lt/481/"
        "bioglan-bells-beach-longboard-classic/main"
    )
    live_post_url = (
        "https://www.worldsurfleague.com/posts/563500/"
        "its-on-day-2-of-the-bioglan-bells-beach-longboard-classic"
    )
    embed_url = (
        "https://www.worldsurfleague.com/videoembed?"
        "contentId=563500&isLive=1&providerCode=aws&providerVideoId=360000"
    )
    publish_url = "https://api.worldsurfleague.com/v1/video/publishpoint?id=360000"
    hls_url = "https://cdn.example/bells_event_live.m3u8"

    live_event_html = (
        "<!DOCTYPE html><html><body>"
        '<a class="live-intro-ctas-cta live-intro-ctas-cta--primary" '
        'href="/posts/563500/its-on-day-2-of-the-bioglan-bells-beach-longboard-classic">'
        "Watch Live</a>"
        '<a class="live-intro-ctas-cta live-intro-ctas-cta--secondary" '
        'href="/posts/563761/replay">Replay</a>'
        "</body></html>"
    )
    live_post_html = (
        "<!DOCTYPE html><html><body>"
        '<div class="video-item-player video-item-player--is-live" '
        'data-content-id="563500" data-provider-code="aws" data-provider-video-id="360000" '
        'data-embed-url="/videoembed?contentId=563500&amp;isLive=1&amp;providerCode=aws&amp;providerVideoId=360000">'
        "</div>"
        "</body></html>"
    )
    embed_html = _embed_html(
        {
            "publishPointUrl": publish_url,
            "publishPointType": "aws",
            "providerVideoId": "360000",
            "contentId": "563500",
            "isLive": True,
            "playerConfig": {"title": "Bells Live"},
        },
        tracking={"event_names": "Bioglan Bells Beach Longboard Classic"},
    )
    publish_json = json.dumps({"videoPublishPoints": {"aws": {"360000": hls_url}}})

    session_live, _ = _make_session(
        {
            live_event_url: (200, live_event_html, "text/html"),
            live_post_url: (200, live_post_html, "text/html"),
            embed_url: (200, embed_html, "text/html"),
            publish_url: (200, publish_json, "application/json"),
            hls_url: (200, SAMPLE_MASTER_M3U8, "application/vnd.apple.mpegurl"),
        }
    )
    _n, cls_live, res_live = session_live.resolve_url_no_redirect(live_event_url)
    plugin_live = cls_live(session_live, res_live)
    assert "720p" in plugin_live.streams()
    assert plugin_live.get_id() == "563500"
    assert plugin_live.get_title() == "Bells Live"
    assert plugin_live.get_category() == "Bioglan Bells Beach Longboard Classic"

    # Offline event page with only secondary Replay CTA must return {}
    offline_event_url = "https://www.worldsurfleague.com/events/2026/ct/543/philippines-pro/main"
    offline_event_html = (
        "<!DOCTYPE html><html><body>"
        '<a class="live-intro-ctas-cta live-intro-ctas-cta--secondary" '
        'href="/posts/562488/replay">Replay</a>'
        "</body></html>"
    )
    session_off, _ = _make_session({offline_event_url: (200, offline_event_html, "text/html")})
    _n2, cls_off, res_off = session_off.resolve_url_no_redirect(offline_event_url)
    assert cls_off(session_off, res_off).streams() == {}
