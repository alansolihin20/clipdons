import logging
import os
import re
from typing import List, Optional

from google import genai

from backend.config import logger

KNOWN_FLASH_MODELS = ['gemini-3.8-flash']


def parse_gemini_model_sort_key(name: str):
    """Sort key for Gemini models: parses major and minor versions (e.g. 3.7, 3.6, 3.5, 2.5, 2.0, 1.5),
    tier (standard > lite/8b > preview/exp), so newest and most capable models come first."""
    name_clean = (name or "").split('/')[-1].lower()
    m = re.search(r'(\d+)(?:\.(\d+))?', name_clean)
    if m:
        major = int(m.group(1))
        minor = int(m.group(2)) if m.group(2) is not None else 0
    else:
        major, minor = 0, 0

    if 'lite' in name_clean or '8b' in name_clean:
        tier = 2
    elif 'exp' in name_clean or 'preview' in name_clean:
        tier = 1
    else:
        tier = 3

    return (major, minor, tier, name_clean)


def get_flash_models_for_key(client: genai.Client) -> List[str]:
    """Dynamically query all available flash models for the given API key.
    Discovers newer versions (e.g., 3.7, 3.6, 3.5) and earlier versions (2.5, 2.0, 1.5),
    merging with known fallback models and sorting in descending order of version/capability."""
    discovered = []
    try:
        models_page = client.models.list()
        for m in models_page:
            name = m.name or ""
            short_name = name.split('/')[-1]
            if "gemini" in short_name.lower() and "flash" in short_name.lower():
                if m.supported_actions and "generateContent" not in m.supported_actions:
                    continue
                # Exclude non-text, specialized, or non-generative tasks
                exclude_keywords = [
                    'tuning', 'thinking', 'vision', 'image', 'tts',
                    'omni', 'customtools', 'embed', 'realtime', 'robotics'
                ]
                if not any(x in short_name.lower() for x in exclude_keywords):
                    if short_name not in discovered:
                        discovered.append(short_name)
    except Exception as e:
        logger.warning(f"Could not dynamically list models: {e}")

    # Prefer provider-discovered models; use the current default only if discovery fails.
    combined_pool = list(dict.fromkeys(discovered or KNOWN_FLASH_MODELS))
    # Prefer newer general-purpose models.
    ordered = sorted(combined_pool, key=parse_gemini_model_sort_key, reverse=True)
    # Spread fallbacks across model versions first: when one family is
    # overloaded (503), its siblings usually are too, while other families are not.
    diverse, seen_families = [], set()
    for name in ordered:
        family = parse_gemini_model_sort_key(name)[:2]  # (major, minor)
        if family not in seen_families:
            seen_families.add(family)
            diverse.append(name)
    diverse += [n for n in ordered if n not in diverse]
    # Bound fallback attempts.
    return diverse[:4]


def get_resilient_gemini_fallback_models(client: genai.Client, requested_model: str = "gemini-2.5-flash") -> List[str]:
    """
    Discovers all available text-capable Gemini models for an API key and constructs a resilient
    multi-pool fallback chain spanning:
      1. Standard Flash (requested / newest)
      2. Flash-Lite (separate serving pool, survives Flash 503 overload spikes)
      3. Previous-gen stable Flash (2.0-flash)
      4. Pro models (separate TPU pool when all Flash/Lite pools are overloaded)
    """
    exclude_keywords = (
        'tuning', 'thinking', 'vision', 'image', 'tts',
        'omni', 'customtools', 'embed', 'realtime', 'robotics', 'audio'
    )
    flash_std: List[str] = []
    flash_lite: List[str] = []
    pro_models: List[str] = []

    try:
        for m in client.models.list():
            name = (m.name or "").split('/')[-1].strip()
            low = name.lower()
            if not low or "gemini" not in low:
                continue
            if m.supported_actions and "generateContent" not in m.supported_actions:
                continue
            if any(k in low for k in exclude_keywords):
                continue
            if "flash" in low and "lite" in low:
                if name not in flash_lite:
                    flash_lite.append(name)
            elif "flash" in low:
                if name not in flash_std:
                    flash_std.append(name)
            elif "pro" in low:
                if name not in pro_models:
                    pro_models.append(name)
    except Exception as e:
        logger.warning(f"Could not dynamically list Gemini models: {e}")

    flash_std.sort(key=parse_gemini_model_sort_key, reverse=True)
    flash_lite.sort(key=parse_gemini_model_sort_key, reverse=True)
    pro_models.sort(key=parse_gemini_model_sort_key, reverse=True)

    discovered_all = set(flash_std + flash_lite + pro_models)
    chain: List[str] = []

    def _add(m_name: str):
        if m_name and m_name not in chain:
            chain.append(m_name)

    req = (requested_model or "").strip()
    # Skip requested model only if discovery succeeded and explicitly proved it doesn't exist
    if req and (not discovered_all or req in discovered_all):
        _add(req)

    # Interleave across capacity pools (Flash -> Flash-Lite -> alternate Flash -> Pro)
    for m in flash_std[:2]:
        _add(m)
    for m in flash_lite[:2]:
        _add(m)
    for m in flash_std[2:]:
        _add(m)
    for m in pro_models[:2]:
        _add(m)

    for safe_default in ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-2.5-pro']:
        if not discovered_all or safe_default in discovered_all:
            _add(safe_default)

    return chain[:7] if chain else ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-2.5-pro']


def list_available_gemini_models(api_key: str = "") -> List[str]:
    """Fetches list of available Gemini models using the user's API key, prioritizing Flash models (newest first)."""
    default_models = list(KNOWN_FLASH_MODELS)
    key_to_use = (api_key or os.environ.get("GEMINI_API_KEY") or "").strip()
    if not key_to_use or key_to_use.lower() == "mock":
        return default_models
    try:
        client = genai.Client(api_key=key_to_use)
        models_page = client.models.list()
        
        flash_models = []
        pro_models = []
        other_models = []
        
        for m in models_page:
            name = m.name or ""
            if "gemini" in name.lower():
                if m.supported_actions and "generateContent" not in m.supported_actions:
                    continue
                
                short_name = name.split('/')[-1]
                exclude_keywords = [
                    'tuning', 'thinking', 'vision', 'image', 'tts',
                    'omni', 'customtools', 'embed', 'realtime', 'robotics'
                ]
                if any(x in short_name.lower() for x in exclude_keywords):
                    continue
                
                if "flash" in short_name.lower():
                    if short_name not in flash_models:
                        flash_models.append(short_name)
                elif "pro" in short_name.lower():
                    if short_name not in pro_models:
                        pro_models.append(short_name)
                elif any(x in short_name.lower() for x in ['lite', 'exp']):
                    if short_name not in other_models:
                        other_models.append(short_name)
        
        # Sort flash models by version descending (e.g. 3.7, 3.6, 3.5, 2.5, 2.0, 1.5)
        ordered_flash = sorted(
            list(dict.fromkeys(flash_models)),
            key=parse_gemini_model_sort_key,
            reverse=True
        )
        ordered_pro = sorted(pro_models, key=parse_gemini_model_sort_key, reverse=True)
        ordered_other = sorted(other_models, key=parse_gemini_model_sort_key, reverse=True)
        
        final_list = ordered_flash + ordered_pro + ordered_other
        if not final_list:
            final_list = default_models
            
        return final_list
    except Exception as e:
        logger.error(f"Error listing models: {e}")
        return default_models
