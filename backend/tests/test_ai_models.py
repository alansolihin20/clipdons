import unittest
from types import SimpleNamespace
from unittest.mock import patch
from backend.services.ai_service import get_flash_models_for_key, list_available_gemini_models


class AvailableModelsTests(unittest.TestCase):
    def test_discovery_does_not_append_unavailable_legacy_models(self):
        client = SimpleNamespace(models=SimpleNamespace(list=lambda: [SimpleNamespace(name='models/gemini-3.8-flash', supported_actions=['generateContent'])]))
        self.assertEqual(get_flash_models_for_key(client), ['gemini-3.8-flash'])
        with patch('backend.services.ai_service.genai.Client', return_value=client):
            self.assertEqual(list_available_gemini_models('test-key'), ['gemini-3.8-flash'])

    def test_default_model_is_current_when_key_is_not_set(self):
        self.assertEqual(list_available_gemini_models('mock'), ['gemini-3.8-flash'])
