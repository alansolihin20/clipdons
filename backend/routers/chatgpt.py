import asyncio
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel
from backend.services.chatgpt_auth import ChatGPTError, chatgpt_auth, require_local
from backend.services.chatgpt_client import model_catalog

router = APIRouter(prefix='/api/chatgpt')


class AccountRequest(BaseModel):
    account_id: str | None = None
    new_account: bool = False


async def operation(request, function, *args):
    require_local(request)
    try:
        return await asyncio.to_thread(function, *args)
    except ChatGPTError as exc:
        raise HTTPException(exc.status, str(exc)) from None


@router.get('/status')
async def status(request: Request):
    return await operation(request, chatgpt_auth.status)


@router.post('/login')
async def login(request: Request, body: AccountRequest):
    return await operation(request, chatgpt_auth.start, body.account_id, body.new_account)


@router.post('/cancel')
async def cancel(request: Request):
    await operation(request, chatgpt_auth.cancel)
    return {'ok': True}


@router.post('/select')
async def select(request: Request, body: AccountRequest):
    return await operation(request, chatgpt_auth.select, body.account_id)


@router.post('/logout')
async def logout(request: Request):
    return await operation(request, chatgpt_auth.logout)


@router.get('/models')
async def models(request: Request, account_id: str):
    require_local(request)
    try:
        return {'models': await model_catalog(account_id)}
    except ChatGPTError as exc:
        raise HTTPException(exc.status, str(exc)) from None
