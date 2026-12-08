import unittest
from types import SimpleNamespace
from unittest.mock import patch
from backend.services.ai_service import (
    get_flash_models_for_key,
    get_resilient_gemini_fallback_models,
    list_available_gemini_models,
)


class AvailableModelsTests(unittest.TestCase):
    def test_discovery_does_not_append_unavailable_legacy_models(self):
        client = SimpleNamespace(models=SimpleNamespace(list=lambda: [SimpleNamespace(name='models/gemini-3.8-flash', supported_actions=['generateContent'])]))
        self.assertEqual(get_flash_models_for_key(client), ['gemini-3.8-flash'])
        with patch('backend.services.ai_service.genai.Client', return_value=client):
            self.assertEqual(list_available_gemini_models('test-key'), ['gemini-3.8-flash'])

    def test_default_model_is_current_when_key_is_not_set(self):
        self.assertEqual(list_available_gemini_models('mock'), ['gemini-3.8-flash'])

    def test_resilient_fallback_spans_flash_lite_and_pro_pools(self):
        models = [
            SimpleNamespace(name='models/gemini-2.5-flash', supported_actions=['generateContent']),
            SimpleNamespace(name='models/gemini-2.5-flash-lite', supported_actions=['generateContent']),
            SimpleNamespace(name='models/gemini-2.0-flash', supported_actions=['generateContent']),
            SimpleNamespace(name='models/gemini-2.5-pro', supported_actions=['generateContent']),
        ]
        client = SimpleNamespace(models=SimpleNamespace(list=lambda: models))
        chain = get_resilient_gemini_fallback_models(client, requested_model='gemini-2.5-flash')
        self.assertIn('gemini-2.5-flash', chain)
        self.assertIn('gemini-2.5-flash-lite', chain)
        self.assertIn('gemini-2.0-flash', chain)
        self.assertIn('gemini-2.5-pro', chain)
        self.assertLess(chain.index('gemini-2.5-flash-lite'), chain.index('gemini-2.5-pro'))
