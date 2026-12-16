"""
Web search (DuckDuckGo) and page content extraction.
"""
import re
import httpx
from duckduckgo_search import DDGS
from bs4 import BeautifulSoup

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Mobile Safari/537.36"
    )
}
RENTAL_SITES = ["mudah.my", "iproperty.com.my", "propertyguru.com.my", "speedrent.com"]


def build_queries(destination: str, budget_max: int, pax: int) -> list[str]:
    area = destination.split(",")[0].strip()
    return [
        f"room for rent near {area} Malaysia mudah.my",
        f"bilik sewa {area} below rm{budget_max} mudah",
        f"room rental {area} Malaysia iproperty propertyguru",
        f"room for rent {area} Malaysia {pax} pax",
    ]


def ddg_search(queries: list[str], max_results: int = 5) -> list[dict]:
    results = []
    seen: set[str] = set()
    with DDGS() as ddgs:
        for q in queries:
            try:
                for r in ddgs.text(q, max_results=max_results):
                    url = r.get("href", "")
                    if url and url not in seen and any(s in url for s in RENTAL_SITES):
                        seen.add(url)
                        results.append({"url": url, "title": r.get("title", ""), "snippet": r.get("body", "")})
            except Exception:
                continue
    return results


async def fetch_page_text(url: str, max_chars: int = 8000) -> str:
    try:
        async with httpx.AsyncClient(headers=HEADERS, timeout=15, follow_redirects=True) as client:
            r = await client.get(url)
        soup = BeautifulSoup(r.text, "lxml")
        for tag in soup(["script", "style", "nav", "footer", "header", "aside", "svg"]):
            tag.decompose()
        text = soup.get_text(separator=" ", strip=True)
        text = re.sub(r"\s+", " ", text)
        return text[:max_chars]
    except Exception as e:
        return f"[Error reading page: {e}]"
