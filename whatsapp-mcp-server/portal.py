import contextlib
import os
from pathlib import Path

import httpx
import uvicorn
from mcp.server.transport_security import TransportSecuritySettings
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from starlette.routing import Mount, Route

from main import mcp

BRIDGE_BASE_URL = os.environ.get("WHATSAPP_API_BASE_URL", "http://127.0.0.1:8085/api")
APPROVAL_BASE_URL = os.environ.get("APPROVAL_BASE_URL", "http://127.0.0.1:8089")
PORTAL_PORT = int(os.environ.get("PORTAL_PORT", "8088"))
STATIC_DIR = Path(__file__).resolve().parent / "static"

# Allow Cloudflare temp tunnel Host headers (*.trycloudflare.com) & mount cleanly at /mcp
mcp.settings.streamable_http_path = "/mcp"
mcp.settings.transport_security = TransportSecuritySettings(
    enable_dns_rebinding_protection=False
)

streamable_app = mcp.streamable_http_app()
sse_app = mcp.sse_app()


@contextlib.asynccontextmanager
async def lifespan(app: Starlette):
    async with mcp.session_manager.run():
        yield


async def root_redirect(request: Request):
    return RedirectResponse(url="/connection", status_code=302)


async def connection_page(request: Request):
    return FileResponse(STATIC_DIR / "connection.html")



async def proxy_events_sse(request: Request):
    query = request.url.query
    target_url = f"{BRIDGE_BASE_URL}/events" + (f"?{query}" if query else "")

    async def event_stream():
        async with httpx.AsyncClient(timeout=None) as client:
            async with client.stream("GET", target_url) as resp:
                async for chunk in resp.aiter_raw():
                    yield chunk

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )



async def proxy_approval(request: Request):
    subpath = request.path_params.get("path", "")
    target_url = f"{APPROVAL_BASE_URL}/api/approval/{subpath}" if subpath else f"{APPROVAL_BASE_URL}/approval"
    body = await request.body()
    headers = {"Content-Type": request.headers.get("content-type", "application/json")}
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.request(
                method=request.method,
                url=target_url,
                content=body if body else None,
                headers=headers,
            )
        return Response(
            content=resp.content,
            status_code=resp.status_code,
            media_type=resp.headers.get("content-type", "application/json"),
            headers={"Cache-Control": "no-store"},
        )
    except httpx.RequestError as exc:
        return JSONResponse({"success": False, "message": f"Approval listener offline: {exc}"}, status_code=503)


async def proxy_bridge(request: Request):
    subpath = request.path_params.get("path", "")
    target_url = f"{BRIDGE_BASE_URL}/{subpath}"
    body = await request.body()
    headers = {"Content-Type": request.headers.get("content-type", "application/json")}
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.request(
                method=request.method,
                url=target_url,
                content=body if body else None,
                headers=headers,
            )
        return Response(
            content=resp.content,
            status_code=resp.status_code,
            media_type=resp.headers.get("content-type", "application/json"),
            headers={"Cache-Control": "no-store"},
        )
    except httpx.RequestError as exc:
        return JSONResponse(
            {"success": False, "state": "bridge_offline", "message": f"Bridge unreachable: {exc}"},
            status_code=503,
        )


async def list_mcp_tools(request: Request):
    tools = await mcp.list_tools()
    return JSONResponse(
        {
            "count": len(tools),
            "tools": [
                {
                    "name": t.name,
                    "description": (t.description or "").strip().splitlines()[0],
                }
                for t in tools
            ],
        }
    )


app = Starlette(
    lifespan=lifespan,
    routes=[
        Route("/", root_redirect, methods=["GET"]),
        Route("/connection", connection_page, methods=["GET"]),
        Route("/approval", proxy_approval, methods=["GET"]),
        Route("/api/approval/{path:path}", proxy_approval, methods=["GET", "POST"]),
        Route("/api/tools", list_mcp_tools, methods=["GET"]),
        Route("/api/events", proxy_events_sse, methods=["GET"]),
        Route("/api/{path:path}", proxy_bridge, methods=["GET", "POST", "DELETE"]),
        Mount("/sse", app=sse_app),
        Mount("/", app=streamable_app),
    ],
    middleware=[
        Middleware(
            CORSMiddleware,
            allow_origins=["*"],
            allow_methods=["*"],
            allow_headers=["*"],
        )
    ],
)

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=PORTAL_PORT, proxy_headers=True, forwarded_allow_ips="*")
