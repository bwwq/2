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

COPY 1.py register.py
COPY refresh_server.py .

ENV DISPLAY=:99
ENV OUTPUT_FILE=/data/nexos_accounts.json

# 默认启动 cookie 刷新服务；注册时通过 docker-compose 覆盖 CMD
CMD ["sh", "-c", "Xvfb :99 -screen 0 1280x720x24 & python refresh_server.py"]
