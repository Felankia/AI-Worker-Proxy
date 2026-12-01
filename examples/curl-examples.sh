#!/bin/bash

# Example cURL commands for AI Worker Proxy

PROXY_URL="https://your-worker.workers.dev/v1/chat/completions"
AUTH_TOKEN="your-secret-proxy-token-here"

echo "=== AI Worker Proxy - cURL Examples ==="
echo

# Example 1: Health check
echo "1. Health check (no auth required)"
curl -X GET "https://your-worker.workers.dev/health"
echo -e "\n"

# Example 2: Simple non-streaming request with "fast" model
echo "2. Simple chat completion with 'fast' model"
curl -X POST "${PROXY_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "fast",
    "messages": [
      {"role": "user", "content": "What is 2+2?"}
    ],
    "stream": false
  }'
echo -e "\n"

# Example 3: Streaming request with "deep-think" model
echo "3. Streaming response with 'deep-think' model"
curl -X POST "${PROXY_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "deep-think",
    "messages": [
      {"role": "user", "content": "Count from 1 to 5"}
    ],
    "stream": true
  }' \
  --no-buffer
echo -e "\n"

# Example 4: With system message and parameters
echo "4. With system message and parameters"
curl -X POST "${PROXY_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "deep-think",
    "messages": [
      {"role": "system", "content": "You are a helpful assistant."},
      {"role": "user", "content": "Tell me a joke"}
    ],
    "temperature": 0.7,
    "max_tokens": 100,
    "stream": false
  }'
echo -e "\n"

# Example 5: Function calling with "deep-think" model
echo "5. Function calling / Tools"
curl -X POST "${PROXY_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "deep-think",
    "messages": [
      {"role": "user", "content": "What is the weather in Paris?"}
    ],
    "tools": [
      {
        "type": "function",
        "function": {
          "name": "get_weather",
          "description": "Get current weather in a location",
          "parameters": {
            "type": "object",
            "properties": {
              "location": {
                "type": "string",
                "description": "City name"
              },
              "unit": {
                "type": "string",
                "enum": ["celsius", "fahrenheit"]
              }
            },
            "required": ["location"]
          }
        }
      }
    ],
    "stream": false
  }'
echo -e "\n"

# Example 6: Multi-turn conversation with "fast" model
echo "6. Multi-turn conversation"
curl -X POST "${PROXY_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "fast",
    "messages": [
      {"role": "user", "content": "My name is Alice"},
      {"role": "assistant", "content": "Nice to meet you, Alice! How can I help you today?"},
      {"role": "user", "content": "What is my name?"}
    ],
    "stream": false
  }'
echo -e "\n"

# Example 7: Using "nvidia" model (OpenAI-compatible provider)
echo "7. Using NVIDIA model"
curl -X POST "${PROXY_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "nvidia",
    "messages": [
      {"role": "user", "content": "Explain quantum computing in simple terms"}
    ],
    "stream": false
  }'
echo -e "\n"

echo -e "\n"

# Example 8: Anthropic format — non-streaming
echo "8. Anthropic format — non-streaming"
ANTHROPIC_URL="https://your-worker.workers.dev/anthropic/v1/messages"
curl -X POST "${ANTHROPIC_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "deep-think",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "Hello! Say one word"}]
  }'
echo -e "\n"

# Example 9: Anthropic format — streaming
echo "9. Anthropic format — streaming"
curl -N -X POST "${ANTHROPIC_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "deep-think",
    "max_tokens": 100,
    "messages": [{"role": "user", "content": "Count from 1 to 3"}],
    "stream": true
  }'
echo -e "\n"

# Example 10: Anthropic format — with system message
echo "10. Anthropic format — with system message"
curl -X POST "${ANTHROPIC_URL}" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${AUTH_TOKEN}" \
  -d '{
    "model": "deep-think",
    "max_tokens": 100,
    "system": "You are a helpful assistant.",
    "messages": [{"role": "user", "content": "Tell me a joke"}],
    "temperature": 0.7
  }'
echo -e "\n"

# =============================================================================
# Google Gemini — native passthrough (/google/ mirrors generativelanguage.googleapis.com)
# =============================================================================
GOOGLE_URL="https://your-worker.workers.dev/google/v1beta/models"

# Example 11: native generateContent with a tool declaration
echo "11. Gemini native — generateContent"
curl -X POST "${GOOGLE_URL}/gemini-2.5-flash:generateContent" \
  -H "Content-Type: application/json" \
  -H "x-goog-api-key: ${AUTH_TOKEN}" \
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Weather in Paris?"}]}],
    "tools": [{"functionDeclarations": [{
      "name": "get_weather",
      "parameters": {"type": "OBJECT", "properties": {"city": {"type": "STRING"}}}
    }]}]
  }'
echo -e "\n"

# Example 12: native streaming (SSE) — tool call round trip
echo "12. Gemini native — streamGenerateContent (SSE)"
curl -N -X POST "${GOOGLE_URL}/gemini-2.5-flash:streamGenerateContent?alt=sse" \
  -H "Content-Type: application/json" \
  -H "x-goog-api-key: ${AUTH_TOKEN}" \
  -d '{
    "contents": [
      {"role": "user", "parts": [{"text": "Weather in Paris?"}]},
      {"role": "model", "parts": [{"functionCall": {"name": "get_weather", "args": {"city": "Paris"}}, "thoughtSignature": "PASTE_SIGNATURE_HERE"}]},
      {"role": "user", "parts": [{"functionResponse": {"name": "get_weather", "response": {"temp": 21}}}]}
    ],
    "tools": [{"functionDeclarations": [{
      "name": "get_weather",
      "parameters": {"type": "OBJECT", "properties": {"city": {"type": "STRING"}}}
    }]}]
  }'
echo -e "\n"

# Example 13: same thing with ?key= instead of a header
echo "13. Gemini native — auth via ?key="
curl -X POST "${GOOGLE_URL}/gemini-2.5-flash:generateContent?key=${AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"contents": [{"role": "user", "parts": [{"text": "Hello"}]}]}'
echo -e "\n"

echo "=== Examples complete ==="
