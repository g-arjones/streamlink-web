"""
$description Global professional surfing league featuring live championship events and heat replays.
$url worldsurfleague.com
$type live, vod
$metadata id
$metadata author
$metadata category
$metadata title
"""

from __future__ import annotations

import json
import re
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from streamlink.exceptions import NoPluginError, PluginError
from streamlink.logger import getLogger
from streamlink.plugin import Plugin, pluginmatcher
from streamlink.plugin.api import validate
from streamlink.stream.hls import HLSStream

log = getLogger(__name__)


def _decode_json_after(
    text: str,
    pattern: re.Pattern[str],
    *,
    required_key: str | None = None,
) -> dict[str, Any] | None:
    """Decode the first matching JSON object appearing immediately after ``pattern``."""
    decoder = json.JSONDecoder()
    for match in pattern.finditer(text):
        try:
            obj, _ = decoder.raw_decode(text, match.end())
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict) or not obj:
            continue
        if required_key is not None and required_key not in obj:
            continue
        return obj
    return None


def _non_empty_str(value: object) -> str | None:
    if isinstance(value, str):
        cleaned = value.strip()
        return cleaned or None
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    return None


@pluginmatcher(
    name="embed",
    pattern=re.compile(r"https?://(?:www\.)?worldsurfleague\.com/videoembed(?:\b|[?#]|$)"),
)
@pluginmatcher(
    name="post",
    pattern=re.compile(r"https?://(?:www\.)?worldsurfleague\.com/posts/(?P<content_id>\d+)(?:/[^?#]*)?"),
)
@pluginmatcher(
    name="event",
    pattern=re.compile(r"https?://(?:www\.)?worldsurfleague\.com/events/[^?#]+"),
)
@pluginmatcher(
    name="home",
    pattern=re.compile(r"https?://(?:www\.)?worldsurfleague\.com/?(?:[?#].*)?$"),
)
class WorldSurfLeague(Plugin):
    _AUTHOR = "World Surf League"
    _DEFAULT_CATEGORY = "Surfing"
    _WSL_HOSTS = frozenset({"worldsurfleague.com", "www.worldsurfleague.com"})

    _YOUTUBE_NOCOOKIE_HOSTS = frozenset(
        {
            "youtube-nocookie.com",
            "www.youtube-nocookie.com",
        }
    )

    _YOUTUBE_HOSTS = (
        frozenset(
            {
                "youtube.com",
                "www.youtube.com",
                "youtu.be",
            }
        )
        | _YOUTUBE_NOCOOKIE_HOSTS
    )

    _RE_EMBED_CONFIG = re.compile(r"\bvar\s+config\s*=\s*")
    _RE_VIDEO_TRACKING = re.compile(r"VideoTracking\.init\(\s*")
    _RE_EVENT_NAME = re.compile(r'"event_names"\s*:\s*"((?:[^"\\]|\\.)*)"')
    _RE_JSONP = re.compile(r"^\s*[A-Za-z_$][\w$]*\s*\(\s*(\{.*\})\s*\)\s*;?\s*$", re.DOTALL)
    _RE_TITLE_SUFFIX = re.compile(r"\s*[|\-]\s*World Surf League\s*$", re.IGNORECASE)
    _RE_POST_ID = re.compile(r"/posts/(\d+)(?=[/?#]|$)")

    _XPATH_PLAYABLE_ATTRS = (
        "(string-length(normalize-space(@data-embed-url)) > 0 or "
        "(string-length(normalize-space(@data-provider-code)) > 0 and "
        "string-length(normalize-space(@data-provider-video-id)) > 0))"
    )

    @staticmethod
    def _clean_ad_query(raw_query: object) -> str:
        """Return a clean query fragment or empty string if unresolved placeholders remain."""
        if not isinstance(raw_query, str):
            return ""
        cleaned = raw_query.strip().lstrip("?&")
        if not cleaned or "_APS_" in cleaned or "{{" in cleaned:
            return ""
        return cleaned

    @classmethod
    def _rewrite_aws_url(
        cls,
        video_url: str,
        dai_query: object = "",
        mediatailor_query: object = "",
    ) -> str:
        """Apply WSL's DAI (dfpkey) and MediaTailor query rules to an AWS publish-point URL."""
        parts = urlsplit(video_url)
        query_pairs = parse_qsl(parts.query, keep_blank_values=True)
        params = dict(query_pairs)

        dfpkey = params.get("dfpkey", "").strip()
        if dfpkey:
            base = f"https://pubads.g.doubleclick.net/ssai/event/{dfpkey}/master.m3u8"
            cleaned_dai = cls._clean_ad_query(dai_query)
            return f"{base}?{cleaned_dai}" if cleaned_dai else base

        if "mediatailor" in params:
            remaining = [(k, v) for k, v in query_pairs if k != "mediatailor"]
            rebuilt_query = urlencode(remaining)
            cleaned_mt = cls._clean_ad_query(mediatailor_query)
            if cleaned_mt:
                rebuilt_query = f"{rebuilt_query}&{cleaned_mt}" if rebuilt_query else cleaned_mt
            return urlunsplit(
                (parts.scheme, parts.netloc, parts.path, rebuilt_query, parts.fragment)
            )

        return video_url

    @classmethod
    def _extract_event_name(cls, text: str) -> str | None:
        for match in cls._RE_EVENT_NAME.finditer(text):
            try:
                decoded = json.loads(f'"{match.group(1)}"')
            except json.JSONDecodeError:
                decoded = match.group(1)
            cleaned = _non_empty_str(decoded)
            if cleaned:
                return cleaned
        return None

    def _is_http_url(self, value: object) -> bool:
        if not isinstance(value, str):
            return False
        parsed = urlsplit(value.strip())
        return parsed.scheme.lower() in {"http", "https"} and bool(parsed.netloc)

    def _resolve_hls(self, hls_url: str, *, is_live: bool) -> dict[str, HLSStream] | None:
        if not self._is_http_url(hls_url):
            log.debug("Ignoring non-HTTP HLS URL: %r", hls_url)
            return None

        streams = HLSStream.parse_variant_playlist(self.session, hls_url)
        if streams:
            return streams

        stream_name = "live" if is_live else "vod"
        return {stream_name: HLSStream(self.session, hls_url)}

    def _resolve_publish_point(self, config: dict[str, Any]) -> str | None:
        publish_url = config.get("publishPointUrl")
        publish_type = str(config.get("publishPointType") or "").strip().lower()
        provider_video_id = _non_empty_str(config.get("providerVideoId"))

        if publish_type == "aws":
            if not self._is_http_url(publish_url) or not provider_video_id:
                log.debug("Missing AWS publishPointUrl or providerVideoId")
                return None

            res = self.session.http.get(publish_url)
            try:
                payload = validate.Schema(validate.parse_json()).validate(res.text)
            except PluginError:
                log.debug("Failed to parse AWS publishpoint JSON")
                return None

            if not isinstance(payload, dict):
                return None
            points = payload.get("videoPublishPoints")
            aws_points = points.get("aws") if isinstance(points, dict) else None
            raw_hls = aws_points.get(provider_video_id) if isinstance(aws_points, dict) else None
            if not isinstance(raw_hls, str) or not raw_hls.strip():
                log.debug("No AWS publish point returned for %s", provider_video_id)
                return None

            return self._rewrite_aws_url(
                raw_hls.strip(),
                dai_query=config.get("daiQuery", ""),
                mediatailor_query=config.get("mediatailorQuery", ""),
            )

        if publish_type == "neulion":
            if not self._is_http_url(publish_url):
                return None
            res = self.session.http.get(publish_url)
            body = res.text
            if match := self._RE_JSONP.match(body):
                body = match.group(1)
            try:
                payload = json.loads(body)
            except json.JSONDecodeError:
                log.debug("Failed to parse neulion publishpoint response")
                return None
            if isinstance(payload, dict):
                return _non_empty_str(payload.get("path"))
            return None

        if isinstance(publish_url, dict):
            return _non_empty_str(publish_url.get("path"))
        if self._is_http_url(publish_url):
            return publish_url.strip()
        return None

    def _resolve_embed(
        self,
        embed_url: str,
        *,
        fallback_id: str | None = None,
        fallback_title: str | None = None,
    ) -> dict[str, HLSStream] | None:
        res = self.session.http.get(embed_url)
        html_text = res.text

        config = _decode_json_after(
            html_text,
            self._RE_EMBED_CONFIG,
            required_key="publishPointUrl",
        )
        if not config:
            log.debug("No videoembed config JSON found at %s", embed_url)
            return None

        tracking = _decode_json_after(html_text, self._RE_VIDEO_TRACKING) or {}
        player_config = config.get("playerConfig")
        if not isinstance(player_config, dict):
            player_config = {}

        self.id = (
            self.id
            or _non_empty_str(config.get("contentId"))
            or _non_empty_str(tracking.get("content_id"))
            or _non_empty_str(config.get("providerVideoId"))
            or fallback_id
        )
        self.title = (
            self.title
            or _non_empty_str(player_config.get("title"))
            or _non_empty_str(tracking.get("content_title"))
            or fallback_title
        )
        self.category = (
            self.category
            or _non_empty_str(tracking.get("event_names"))
            or self._extract_event_name(html_text)
            or self._DEFAULT_CATEGORY
        )

        hls_url = self._resolve_publish_point(config)
        if not hls_url:
            return None

        return self._resolve_hls(hls_url, is_live=bool(config.get("isLive")))

    def _iter_youtube_iframe_urls(self, doc: Any, base_url: str) -> list[str]:
        urls: list[str] = []
        for iframe in doc.xpath(".//iframe[@src]"):
            raw_src = _non_empty_str(iframe.get("src"))
            if not raw_src:
                continue
            resolved = urljoin(base_url, raw_src)
            parts = urlsplit(resolved)
            host = (parts.hostname or "").lower()
            if host not in self._YOUTUBE_HOSTS:
                continue
            if host in self._YOUTUBE_NOCOOKIE_HOSTS:
                netloc = f"www.youtube.com:{parts.port}" if parts.port else "www.youtube.com"
                resolved = urlunsplit(
                    (parts.scheme, netloc, parts.path, parts.query, parts.fragment)
                )
            urls.append(resolved)
        return urls

    @classmethod
    def _extract_page_title(cls, doc: Any) -> str | None:
        og_title = _non_empty_str(doc.xpath("string(.//meta[@property='og:title']/@content)"))
        if og_title:
            return og_title
        raw_title = _non_empty_str(doc.xpath("string(.//title)"))
        if not raw_title:
            return None
        return _non_empty_str(cls._RE_TITLE_SUFFIX.sub("", raw_title))

    @classmethod
    def _has_class(cls, element: Any, token: str) -> bool:
        classes = (element.get("class") or "").split()
        return token in classes

    def _find_player_element(
        self,
        doc: Any,
        *,
        live_only: bool,
        exclude_content_feed: bool,
    ) -> Any | None:
        live_players = doc.xpath(
            ".//div[contains(concat(' ', normalize-space(@class), ' '), ' video-item-player ')"
            " and contains(concat(' ', normalize-space(@class), ' '),"
            " ' video-item-player--is-live ')"
            f" and {self._XPATH_PLAYABLE_ATTRS}]"
        )
        if live_players:
            return live_players[0]
        if live_only:
            return None

        players = doc.xpath(
            ".//div[contains(concat(' ', normalize-space(@class), ' '), ' video-item-player ')"
            f" and {self._XPATH_PLAYABLE_ATTRS}]"
        )
        if not players:
            players = doc.xpath(f".//*[{self._XPATH_PLAYABLE_ATTRS}]")

        for candidate in players:
            if exclude_content_feed and self._has_class(
                candidate, "video-item-player--is-content-feed"
            ):
                continue
            return candidate
        return None

    def _find_live_post_urls(self, doc: Any, page_url: str) -> list[str]:
        candidates: list[str] = []
        seen: set[str] = {page_url}

        def _add_href(raw_href: object) -> None:
            href = _non_empty_str(raw_href)
            if not href:
                return
            resolved = urljoin(page_url, href)
            parts = urlsplit(resolved)
            host = (parts.hostname or "").lower()
            if parts.scheme.lower() not in {"http", "https"} or host not in self._WSL_HOSTS:
                return
            if resolved not in seen:
                seen.add(resolved)
                candidates.append(resolved)

        # 1. Featured live event hero CTA on homepage
        for anchor in doc.xpath(
            ".//*[contains(concat(' ', normalize-space(@class), ' '), ' featured-event-card ')"
            " and @data-event-status='live']"
            "//a[contains(concat(' ', normalize-space(@class), ' '),"
            " ' live-intro-ctas-cta--primary ') and @href]"
        ):
            _add_href(anchor.get("href"))

        # 2. Primary "Watch Live" CTA button (homepage & live /events/.../main pages)
        for anchor in doc.xpath(
            ".//a[contains(concat(' ', normalize-space(@class), ' '),"
            " ' live-intro-ctas-cta--primary ') and @href]"
        ):
            label = " ".join(anchor.itertext()).strip().lower()
            if "live" in label:
                _add_href(anchor.get("href"))

        # 3. Schedule strip watch-live event links (additional simultaneous live events)
        for anchor in doc.xpath(
            ".//a[@href and .//*[contains(concat(' ', normalize-space(@class), ' '), "
            "' event-item__watch-live ')]]"
        ):
            _add_href(anchor.get("href"))

        return candidates

    def _resolve_page(
        self,
        page_url: str,
        *,
        allow_live_redirect: bool,
        live_only: bool,
        exclude_content_feed: bool,
    ):
        res = self.session.http.get(page_url)
        html_text = res.text
        doc = validate.Schema(validate.parse_html()).validate(html_text)
        if doc is None:
            log.debug("Empty HTML response for %s", page_url)
            return None

        page_title = self._extract_page_title(doc)
        event_name = self._extract_event_name(html_text)
        player = self._find_player_element(
            doc,
            live_only=live_only,
            exclude_content_feed=exclude_content_feed,
        )

        if player is None:
            if allow_live_redirect:
                for live_url in self._find_live_post_urls(doc, page_url):
                    log.debug("Following live WSL broadcast link: %s", live_url)
                    self.id = None
                    self.title = None
                    self.category = None
                    streams = self._resolve_page(
                        live_url,
                        allow_live_redirect=False,
                        live_only=False,
                        exclude_content_feed=False,
                    )
                    if streams:
                        return streams

            for yt_iframe in self._iter_youtube_iframe_urls(doc, page_url):
                log.debug("Delegating embedded YouTube iframe: %s", yt_iframe)
                try:
                    streams = self.session.streams(yt_iframe)
                except NoPluginError:
                    log.debug("Skipping non-playable YouTube iframe: %s", yt_iframe)
                    continue
                if streams:
                    self.title = self.title or page_title
                    self.category = self.category or event_name or self._DEFAULT_CATEGORY
                    return streams

            log.debug("No playable WSL video player found on %s", page_url)
            return None

        content_id = _non_empty_str(player.get("data-content-id"))
        provider_code = _non_empty_str(player.get("data-provider-code")) or ""
        provider_video_id = _non_empty_str(player.get("data-provider-video-id"))
        embed_path = _non_empty_str(player.get("data-embed-url"))
        video_title = _non_empty_str(player.get("data-video-title"))

        url_post_match = self._RE_POST_ID.search(urlsplit(page_url).path)
        url_post_id = url_post_match.group(1) if url_post_match else None

        self.id = content_id or url_post_id or self.id
        self.title = video_title
        self.category = event_name

        if provider_code.lower() == "youtube" and provider_video_id:
            self.id = self.id or provider_video_id
            self.title = self.title or page_title
            self.category = self.category or self._DEFAULT_CATEGORY
            yt_url = f"https://www.youtube.com/watch?v={provider_video_id}"
            log.debug("Delegating YouTube provider video: %s", yt_url)
            return self.session.streams(yt_url)

        if embed_path:
            embed_url = urljoin(page_url, embed_path)
            return self._resolve_embed(
                embed_url,
                fallback_id=provider_video_id,
                fallback_title=page_title,
            )

        if provider_code and provider_video_id:
            query: dict[str, str] = {
                "providerCode": provider_code,
                "providerVideoId": provider_video_id,
            }
            if self.id:
                query["contentId"] = self.id
            embed_url = urljoin(page_url, f"/videoembed?{urlencode(query)}")
            return self._resolve_embed(
                embed_url,
                fallback_id=provider_video_id,
                fallback_title=page_title,
            )

        return None

    def _get_streams(self):
        self.author = self._AUTHOR

        if self.matches["embed"]:
            return self._resolve_embed(self.url)

        if self.matches["home"]:
            return self._resolve_page(
                self.url,
                allow_live_redirect=True,
                live_only=True,
                exclude_content_feed=True,
            )

        if self.matches["event"]:
            return self._resolve_page(
                self.url,
                allow_live_redirect=True,
                live_only=False,
                exclude_content_feed=True,
            )

        if self.matches["post"]:
            self.id = self.match["content_id"]
        return self._resolve_page(
            self.url,
            allow_live_redirect=False,
            live_only=False,
            exclude_content_feed=False,
        )


__plugin__ = WorldSurfLeague
