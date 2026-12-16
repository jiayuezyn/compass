from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
import uvicorn

from models import SearchRequest, SearchResponse, GeocodeResponse
from agent import run_search_agent
from transit import geocode_address

app = FastAPI(title="Compass API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/health")
async def health():
    return {"status": "ok", "service": "Compass API"}


@app.post("/api/search", response_model=SearchResponse)
async def search(request: SearchRequest):
    try:
        return await run_search_agent(request)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/geocode", response_model=GeocodeResponse)
async def geocode(address: str = Query(..., min_length=2)):
    result = await geocode_address(address)
    if not result:
        raise HTTPException(status_code=404, detail="Address not found")
    return result


if __name__ == "__main__":
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
