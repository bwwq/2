FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb \
    libgtk-3-0 \
    libdbus-glib-1-2 \
    libxt6 \
    libx11-xcb1 \
    libasound2 \
    libpci3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
RUN python -m camoufox fetch

COPY 1.py .

ENV DISPLAY=:99
ENV OUTPUT_FILE=/data/nexos_accounts.json

CMD ["sh", "-c", "Xvfb :99 -screen 0 1280x720x24 & python 1.py"]
